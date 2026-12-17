// The note after a compaction through Pi itself, driven by a scripted model
// (tests/helpers/fake-model.mjs): what the next requests carry, and that a resume keeps it in place.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeModel } from "./helpers/fake-model.mjs";
import { makeAgentDir, startMypi } from "./helpers/probe.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

const text = (message) => (typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join(""));

test("after a compaction, every request restates the goal and the running command at the same place, also after a resume", async () => {
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: "sleep 120", run_in_background: true } }),
		() => ({ text: "started it" }),
		() => ({ text: "SUMMARY-OF-EARLIER" }),
		() => ({ text: "after compaction" }),
		() => ({ tool: "goal_update", args: { status: "complete", summary: "done, checked" } }),
		() => ({ text: "goal done" }),
		() => ({ text: "resumed" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	// Keep almost nothing, so the compaction has something to summarize.
	const settingsPath = join(agent.agentDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, "utf8")), compaction: { keepRecentTokens: 1 } }));
	cleanups.push(model.close, () => agent.cleanup());

	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("start the job", 60_000);
	const command = model.requests[1].messages.findLast((each) => each.role === "tool");
	const id = /\b(b\d+)\b/.exec(text(command))?.[1];
	assert.ok(id, text(command));
	await pi.request({ type: "prompt", message: "/goal finish the report" });
	const compacted = await pi.request({ type: "compact" }, 60_000);
	assert.ok(compacted.summary?.includes("SUMMARY-OF-EARLIER"), JSON.stringify(compacted));

	await pi.prompt("what now", 60_000);
	const after = model.requests[3].messages;
	const notes = after.filter((each) => text(each).startsWith("[After compaction"));
	assert.equal(notes.length, 1, JSON.stringify(after.map(text)));
	const note = text(notes[0]);
	assert.ok(note.includes("<goal>\nfinish the report\n</goal>"), note);
	assert.ok(note.includes(`- ${id} (`) && note.includes("background command; output: "), note);
	const at = (messages, match) => messages.findIndex((each) => text(each).includes(match));
	assert.ok(at(after, "SUMMARY-OF-EARLIER") < at(after, "[After compaction") && at(after, "[After compaction") < at(after, "what now"), "summary, note, then the new prompt");
	// The goal's next lap starts after prompt() returns: the note stays byte-identical and in place.
	const deadline = Date.now() + 30_000;
	while (model.requests.length < 6 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	const second = model.requests[4].messages;
	assert.equal(text(second[at(second, "[After compaction")]), note);
	assert.deepEqual(second.slice(0, at(second, "[After compaction") + 1).map(text), after.slice(0, at(after, "[After compaction") + 1).map(text), "the prefix up to the note is unchanged");
	await pi.close();

	const resumed = startMypi({ agent, extraArgs: ["--continue"] });
	cleanups.push(() => resumed.close());
	await resumed.request({ type: "get_state" }, 60_000);
	await resumed.prompt("and now", 60_000);
	const last = model.requests.at(-1).messages;
	assert.equal(last.filter((each) => text(each).startsWith("[After compaction")).length, 1);
	assert.deepEqual(last.slice(0, at(last, "[After compaction") + 1).map(text), after.slice(0, at(after, "[After compaction") + 1).map(text), "a resume keeps the same prefix");
});

test("a compaction inside a run puts the note into the very next request of that run", async () => {
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: "sleep 120", run_in_background: true } }),
		() => ({ tool: "bash", args: { command: "seq 100000 106000" } }),
		() => ({ text: "SUMMARY-IN-RUN" }),
		() => ({ text: "carried on" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	// A window the second command's output fills (Pi estimates from text: no usage from this model), so Pi compacts before the next request of the run.
	const modelsPath = join(agent.agentDir, "models.json");
	const models = JSON.parse(readFileSync(modelsPath, "utf8"));
	models.providers.fake.models[0].contextWindow = 10000;
	writeFileSync(modelsPath, JSON.stringify(models));
	const settingsPath = join(agent.agentDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, "utf8")), compaction: { reserveTokens: 4000, keepRecentTokens: 1 } }));
	cleanups.push(model.close, () => agent.cleanup());
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	const events = await pi.prompt("go", 120_000);
	assert.ok(events.some((event) => event.type === "compaction_end" && event.reason === "threshold" && !event.aborted), "a threshold compaction ran");
	const summaryAt = model.requests.findIndex((request) => text(request.messages.at(-1)).includes("seq 100000") || request.messages.some((each) => text(each).includes("context summarization")));
	assert.ok(summaryAt > 0, "the summary request");
	const next = model.requests[summaryAt + 1].messages;
	const notes = next.filter((each) => text(each).startsWith("[After compaction"));
	assert.equal(notes.length, 1, JSON.stringify(next.map((each) => `${each.role}:${text(each).slice(0, 50)}`)));
	assert.match(text(notes[0]), /- b1 \(.*\): background command; output: /);
	assert.ok(!text(notes[0]).includes("<goal>"), "no goal, no goal part");
	assert.equal(text(next.at(-1)).startsWith("[After compaction"), true, "the note follows the kept messages; nothing new came after the compaction yet");
});

test("a background end queued during a run that compacts reaches the model once", async () => {
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: "sleep 0.2", run_in_background: true } }),
		// The end arrives while this runs, so it waits in Pi's queue; this output then makes Pi compact.
		() => ({ tool: "bash", args: { command: "sleep 1; seq 100000 106000" } }),
		() => ({ text: "SUMMARY-IN-RUN" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const modelsPath = join(agent.agentDir, "models.json");
	const models = JSON.parse(readFileSync(modelsPath, "utf8"));
	models.providers.fake.models[0].contextWindow = 10000;
	writeFileSync(modelsPath, JSON.stringify(models));
	const settingsPath = join(agent.agentDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, "utf8")), compaction: { reserveTokens: 4000, keepRecentTokens: 1 } }));
	cleanups.push(model.close, () => agent.cleanup());
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	const events = await pi.prompt("go", 120_000);
	assert.ok(events.some((event) => event.type === "compaction_end" && event.reason === "threshold" && !event.aborted), "a threshold compaction ran");
	// Anything queued twice would arrive after this run as well.
	await new Promise((resolve) => setTimeout(resolve, 1500));
	const ends = pi.events.filter((event) => event.type === "message_end" && event.message.role === "custom" && /Background command b1 .*exited/.test(text(event.message)));
	assert.equal(ends.length, 1, `the end was delivered ${ends.length} times`);
});

test("a continued subagent that compacts during its run still reports its answer", async () => {
	const isSummary = (request) => request.messages.some((each) => text(each).includes("context summarization"));
	// Its first message names its task; after its compaction its own system prompt holds its note.
	const isChild = (request) =>
		text(request.messages[0] ?? {}).includes("You are a subagent:") || request.messages.some((each) => each.role === "user" && text(each).includes("CHILD-TASK"));
	const scripts = {
		parent: [
			() => ({ tool: "agent", args: { description: "child", prompt: "CHILD-TASK: say hello." } }),
			() => ({ text: "started" }),
			// The first report arrives: continue the child.
			() => ({ tool: "agent_send", args: { id: "a1", message: "Now list the numbers." } }),
			() => ({ text: "sent" }),
		],
		child: [
			() => ({ text: "FIRST-REPORT" }),
			// Its output fills the window, so Pi compacts before the run's next request.
			() => ({ tool: "bash", args: { command: "seq 100000 106000" } }),
			() => ({ text: "SECOND-REPORT" }),
		],
	};
	const seen = { parent: [], child: [] };
	const route = (request) => {
		if (isSummary(request)) return { text: "SUMMARY-OF-CHILD" };
		const who = isChild(request) ? "child" : "parent";
		seen[who].push(request);
		return scripts[who][seen[who].length - 1]?.() ?? { text: "ok" };
	};
	const model = await fakeModel(Array.from({ length: 30 }, () => route));
	const agent = makeAgentDir();
	model.install(agent);
	const modelsPath = join(agent.agentDir, "models.json");
	const models = JSON.parse(readFileSync(modelsPath, "utf8"));
	models.providers.fake.models[0].contextWindow = 10000;
	writeFileSync(modelsPath, JSON.stringify(models));
	const settingsPath = join(agent.agentDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(settingsPath, "utf8")), compaction: { reserveTokens: 4000, keepRecentTokens: 1 } }));
	cleanups.push(model.close, () => agent.cleanup());
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);

	const deadline = Date.now() + 60_000;
	const reported = () => seen.parent.some((request) => JSON.stringify(request.messages).includes("SECOND-REPORT"));
	while (!reported() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(model.requests.some(isSummary), "the child compacted");
	assert.ok(reported(), JSON.stringify(seen.parent.at(-1)?.messages.slice(-2)));
});
