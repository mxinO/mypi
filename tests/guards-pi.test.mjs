// The file guard and the shell snapshot through Pi itself, driven by a scripted model
// (tests/helpers/fake-model.mjs): what reaches the file, and what a command can run.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { guardTexts } from "../extensions/file-guard.ts";
import { fakeModel, lastToolResult } from "./helpers/fake-model.mjs";
import { makeAgentDir, startMypi } from "./helpers/probe.mjs";
import { toolCalls } from "./helpers/pi-rpc.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

async function session(steps, env) {
	const model = await fakeModel(steps);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent, env });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	const state = await pi.request({ type: "get_state" }, 60_000);
	return { model, agent, pi, state };
}

test("edit and write change a file only after it was read, and not after it changed", async () => {
	const work = join(tmpdir(), `mypi-guard-pi-${process.pid}`);
	mkdirSync(work, { recursive: true });
	cleanups.push(() => import("node:fs").then((fs) => fs.rmSync(work, { recursive: true, force: true })));
	const file = join(work, "notes.txt");
	const fresh = join(work, "fresh.txt");
	writeFileSync(file, "alpha\n");
	const { model, pi } = await session([
		() => ({ tool: "edit", args: { path: file, edits: [{ oldText: "alpha", newText: "unread" }] } }),
		() => ({ tool: "write", args: { path: file, content: "overwritten\n" } }),
		() => ({ tool: "read", args: { path: file } }),
		() => ({ tool: "edit", args: { path: file, edits: [{ oldText: "alpha", newText: "beta" }] } }),
		() => ({ tool: "bash", args: { command: `echo gamma >> '${file}'` } }),
		() => ({ tool: "edit", args: { path: file, edits: [{ oldText: "beta", newText: "stale" }] } }),
		() => ({ tool: "read", args: { path: file } }),
		() => ({ tool: "edit", args: { path: file, edits: [{ oldText: "beta", newText: "delta" }] } }),
		() => ({ tool: "write", args: { path: fresh, content: "one\n" } }),
		() => ({ tool: "edit", args: { path: fresh, edits: [{ oldText: "one", newText: "two" }] } }),
	]);
	const calls = toolCalls(await pi.prompt("go", 60_000));
	assert.deepEqual(
		calls.map((call) => [call.name, call.isError]),
		[["edit", true], ["write", true], ["read", false], ["edit", false], ["bash", false], ["edit", true], ["read", false], ["edit", false], ["write", false], ["edit", false]],
	);
	assert.equal(lastToolResult(model.requests[1]), guardTexts.notRead(file, "edit"));
	assert.equal(lastToolResult(model.requests[2]), guardTexts.notRead(file, "write"));
	assert.equal(lastToolResult(model.requests[6]), guardTexts.changed(file));
	assert.equal(readFileSync(file, "utf8"), "delta\ngamma\n", "only the edits after a read reached the file");
	assert.equal(readFileSync(fresh, "utf8"), "two\n");
});

test("a function from the user's login shell runs in a bash command", async () => {
	const home = join(tmpdir(), `mypi-home-pi-${process.pid}`);
	mkdirSync(home, { recursive: true });
	cleanups.push(() => import("node:fs").then((fs) => fs.rmSync(home, { recursive: true, force: true })));
	writeFileSync(join(home, ".bashrc"), "mypi_probe() { echo \"probe says $1\"; }\nalias ls='echo aliased'\n");
	writeFileSync(join(home, ".bash_profile"), ". ~/.bashrc\n");
	const { model, pi, state } = await session([() => ({ tool: "bash", args: { command: "mypi_probe hi; ls -d /" } })], { HOME: home });
	// The snapshot is taken in the background at session start, and its file appears once it is in use.
	const snapshot = join(tmpdir(), `mypi-${userInfo().uid}`, state.sessionId, "functions.sh");
	const deadline = Date.now() + 15_000;
	while (!existsSync(snapshot) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	await pi.prompt("go", 60_000);
	assert.equal(lastToolResult(model.requests[1]), "probe says hi\n/\n");
});

test("a long bash result keeps its first and last lines; the description says so", async () => {
	const { model, pi } = await session([() => ({ tool: "bash", args: { command: "seq 1 5000; exit 3" } }), () => ({ text: "done" })]);
	const calls = toolCalls(await pi.prompt("go", 60_000));
	assert.deepEqual(calls.map((call) => [call.name, call.isError]), [["bash", true]]);
	const text = lastToolResult(model.requests[1]);
	assert.ok(text.startsWith("1\n2\n3\n"), text.slice(0, 20));
	assert.ok(text.includes("\n1000\n\n(lines 1001-4000 of 5000 omitted)\n\n4001\n"));
	const match = /\n5000\n\n\[Lines 1001-4000 of 5000 omitted above\. Full output: (\S+\/mypi-\d+\/[^/]+\/bash-[0-9a-f]{16}\.log)\]\n\nCommand exited with code 3$/.exec(text);
	assert.ok(match, text.slice(-200));
	assert.equal(readFileSync(match[1], "utf8"), Array.from({ length: 5000 }, (_, i) => `${i + 1}\n`).join(""));
	const bash = model.requests[0].tools.find((tool) => (tool.function?.name ?? tool.name) === "bash");
	const description = bash.function?.description ?? bash.description;
	assert.ok(description.includes("keeps up to 1000 lines or 8KB from each end"), description);
	assert.ok(!description.includes("truncated to last"));
});

test("a bash result over 16KB that Pi keeps whole is cut the same way, its whole output saved", async () => {
	// 1000 lines of 41 bytes: under Pi's 2000 lines and 50KB, over mypi's 16KB.
	const { model, pi } = await session([() => ({ tool: "bash", args: { command: "seq -f '%040g' 1 1000" } }), () => ({ text: "done" })]);
	const calls = toolCalls(await pi.prompt("go", 60_000));
	assert.deepEqual(calls.map((call) => [call.name, call.isError]), [["bash", false]]);
	const text = lastToolResult(model.requests[1]);
	const kept = Math.floor((8 * 1024) / 41);
	const pad = (n) => String(n).padStart(40, "0");
	assert.ok(text.startsWith(`${pad(1)}\n${pad(2)}\n`), text.slice(0, 90));
	assert.ok(text.includes(`\n${pad(kept)}\n\n(lines ${kept + 1}-${1000 - kept} of 1000 omitted)\n\n${pad(1001 - kept)}\n`));
	const match = /\n\[Lines \d+-\d+ of 1000 omitted above\. Full output: (\S+\/bash-[0-9a-f]{16}\.log)\]$/.exec(text);
	assert.ok(match, text.slice(-160));
	const saved = readFileSync(match[1], "utf8").split("\n");
	assert.equal(saved.length, 1001);
	assert.equal(saved[499], pad(500));
	assert.ok(Buffer.byteLength(text) < 16 * 1024 + 200, String(Buffer.byteLength(text)));
});

test("a command's whole output is in mypi's file only: Pi's own copy is removed", async () => {
	// Over Pi's 50KB, so Pi saves a copy too; the mark finds it among other runs' files.
	const mark = `mark-${process.pid}-${Date.now()}`;
	// Over 1MB, so Pi's structured result names its copy too.
	const { model, pi } = await session([() => ({ tool: "bash", args: { command: `seq 1 60000 | sed "s/^/${mark} /"` } }), () => ({ text: "done" })]);
	const events = await pi.prompt("go", 60_000);
	const text = lastToolResult(model.requests[1]);
	const file = /Full output: (\S+\/bash-[0-9a-f]{16}\.log)\]$/.exec(text)?.[1];
	assert.ok(file, text.slice(-200));
	assert.equal(readFileSync(file, "utf8").split("\n").length, 60001);
	// Pi did make its copy (its live updates say the output was truncated), and its TUI named mypi's file.
	const updates = events.filter((event) => event.type === "tool_execution_update" && event.partialResult?.details?.truncation?.truncated);
	assert.ok(updates.length > 0, "Pi saved a copy");
	assert.ok(updates.every((event) => event.partialResult.details.fullOutputPath === file));
	const end = events.find((event) => event.type === "tool_execution_end");
	assert.equal(end.result.structuredContent?.full_output_path, file);
	const { readdirSync } = await import("node:fs");
	const piCopies = readdirSync(tmpdir()).filter((name) => /^pi-bash-[0-9a-f]{16}\.log$/.test(name) && readFileSync(join(tmpdir(), name), "utf8").includes(mark));
	assert.deepEqual(piCopies, []);
});

test("a command moved to the background keeps writing the one file it started", async () => {
	const { model, pi } = await session(
		[() => ({ tool: "bash", args: { command: "seq 1 3000; sleep 3; echo after-move" } }), () => ({ text: "done" })],
		{ MYPI_TEST_MOVE_SECONDS: "1" },
	);
	await pi.prompt("go", 60_000);
	const text = lastToolResult(model.requests[1]);
	const file = /moved to the background as b\d+; .* Its output is written to (\S+\/bash-[0-9a-f]{16}\.log);/.exec(text)?.[1];
	assert.ok(file, text.slice(0, 300));
	const deadline = Date.now() + 15_000;
	while (!readFileSync(file, "utf8").includes("after-move") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(readFileSync(file, "utf8"), `${Array.from({ length: 3000 }, (_, i) => `${i + 1}\n`).join("")}after-move\n`);

	// Short before the move: its file is made then, with what came before.
	const short = await session([() => ({ tool: "bash", args: { command: "echo before; sleep 3; echo after" } }), () => ({ text: "done" })], { MYPI_TEST_MOVE_SECONDS: "1" });
	await short.pi.prompt("go", 60_000);
	const shortText = lastToolResult(short.model.requests[1]);
	const shortFile = /Its output is written to (\S+\/bash-[0-9a-f]{16}\.log);/.exec(shortText)?.[1];
	assert.ok(shortFile, shortText.slice(0, 300));
	const until = Date.now() + 15_000;
	while (!readFileSync(shortFile, "utf8").includes("after") && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(readFileSync(shortFile, "utf8"), "before\nafter\n");
});

test("a subagent has mypi's guards and output file, and waits for its background commands", async () => {
	const work = join(tmpdir(), `mypi-child-pi-${process.pid}`);
	mkdirSync(work, { recursive: true });
	cleanups.push(() => import("node:fs").then((fs) => fs.rmSync(work, { recursive: true, force: true })));
	const file = join(work, "unread.txt");
	writeFileSync(file, "alpha\n");
	// The parent's and the child's requests arrive interleaved: each follows its own script.
	const isChild = (request) => JSON.stringify(request.messages.find((message) => message.role === "user")?.content ?? "").includes("CHILD-TASK");
	const scripts = {
		parent: [() => ({ tool: "agent", args: { description: "child check", prompt: "CHILD-TASK: run the checks." } })],
		child: [
			() => ({ tool: "bash", args: { command: "seq 1 5000" } }),
			() => ({ tool: "edit", args: { path: file, edits: [{ oldText: "alpha", newText: "beta" }] } }),
			() => ({ tool: "bash", args: { command: "sleep 1; echo bg-done", run_in_background: true } }),
			() => ({ text: "answering early" }),
			() => ({ text: "still answering early" }),
			() => ({ text: "child done" }),
		],
	};
	const seen = { parent: [], child: [] };
	const route = (request) => {
		const who = isChild(request) ? "child" : "parent";
		seen[who].push(request);
		return scripts[who][seen[who].length - 1]?.() ?? { text: "ok" };
	};
	const { pi } = await session(Array.from({ length: 20 }, () => route));
	await pi.prompt("go", 60_000);
	const deadline = Date.now() + 30_000;
	while (seen.child.length < 6 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(seen.child.length, 6, "the child ran its script");

	const [first] = seen.child;
	const names = first.tools.map((tool) => tool.function?.name ?? tool.name);
	// It declares its parent's tools (for the prompt cache); its first message names those it lacks.
	assert.deepEqual(names, seen.parent[0].tools.map((tool) => tool.function?.name ?? tool.name));
	assert.match(JSON.stringify(first.messages.at(-1)), /The tools agent, agent_send, goal_create and goal_update are listed but not available to you: any call to them fails, so do the work yourself\./);
	for (const present of ["task_stop", "task_list", "task_send"]) assert.ok(names.includes(present), `${present} not in ${names}`);
	const long = lastToolResult(seen.child[1]);
	const saved = /\n5000\n\n\[Lines 1001-4000 of 5000 omitted above\. Full output: (\S+\/bash-[0-9a-f]{16}\.log)\]$/.exec(long)?.[1];
	assert.ok(saved, long.slice(-200));
	assert.equal(readFileSync(saved, "utf8").split("\n").length, 5001);
	assert.equal(lastToolResult(seen.child[2]), guardTexts.notRead(file, "edit"));
	assert.equal(readFileSync(file, "utf8"), "alpha\n");
	assert.match(lastToolResult(seen.child[3]), /^Started background command b1;/);
	// Its first answer with b1 running is met with the note; its second waits for b1's end.
	const text = (request) => JSON.stringify(request.messages.slice(-1));
	assert.ok(text(seen.child[4]).includes("still running, and this one-shot run waits"), text(seen.child[4]));
	assert.ok(text(seen.child[5]).includes("Background command b1 (sleep 1; echo bg-done) exited with code 0"), text(seen.child[5]));
});

test("a subagent waiting for its background command reads a message, and can be interrupted and stopped", async () => {
	// A duration no other run uses, so the process check sees only this test's command.
	const nap = `sleep 7${process.pid}`;
	const isChild = (request) => JSON.stringify(request.messages.find((message) => message.role === "user")?.content ?? "").includes("CHILD-WAIT");
	const scripts = {
		parent: [
			() => ({ tool: "agent", args: { description: "waiter", prompt: "CHILD-WAIT: start it and wait." } }),
			() => ({ text: "started" }),
			() => ({ tool: "agent_send", args: { id: "a1", message: "/tmp/STEER-NOW is the path; a leading slash is text" } }),
			() => ({ text: "steered" }),
			() => ({ tool: "agent_send", args: { id: "a1", message: "PING-NOW", interrupt: true } }),
			() => ({ text: "sent" }),
			() => ({ tool: "task_stop", args: { id: "a1" } }),
			() => ({ text: "stopped" }),
		],
		child: [() => ({ tool: "bash", args: { command: nap, run_in_background: true } }), () => ({ text: "waiting" }), () => ({ text: "waiting again" })],
	};
	const seen = { parent: [], child: [] };
	const route = (request) => {
		const who = isChild(request) ? "child" : "parent";
		seen[who].push(request);
		return scripts[who][seen[who].length - 1]?.() ?? { text: "ok" };
	};
	const { pi } = await session(Array.from({ length: 30 }, () => route));
	const { execSync } = await import("node:child_process");
	// The bracket keeps pgrep from matching its own shell.
	const pattern = `slee[p] 7${process.pid}$`;
	const sleeping = () => execSync(`pgrep -f '${pattern}' || true`).toString().trim() !== "";
	// A failed run must not leave its long sleep behind.
	cleanups.push(() => void execSync(`pkill -f '${pattern}' || true`));
	const until = async (check, what) => {
		const deadline = Date.now() + 20_000;
		while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
		assert.ok(check(), what);
	};
	await pi.prompt("go", 60_000);
	// The child answers twice (the second after the note) and then waits for its command.
	await until(() => seen.child.length >= 3 && sleeping(), "the child is waiting with its command running");
	await new Promise((resolve) => setTimeout(resolve, 500));

	// A plain message reaches it while it waits, and the command keeps running.
	await pi.prompt("steer it", 60_000);
	await until(() => seen.child.some((request) => JSON.stringify(request.messages).includes("STEER-NOW")), "the message reached the waiting child");
	assert.ok(sleeping(), "a message keeps the command");

	await pi.prompt("interrupt it", 60_000);
	await until(() => seen.child.some((request) => JSON.stringify(request.messages).includes("PING-NOW")), "the interrupt reached the child");
	assert.ok(sleeping(), "an interrupt keeps the command");

	const started = Date.now();
	const events = await pi.prompt("stop it", 60_000);
	const stop = toolCalls(events).find((call) => call.name === "task_stop");
	assert.ok(stop && !stop.isError && /^a1 stopped\./.test(stop.result.content[0].text), JSON.stringify(stop));
	assert.ok(Date.now() - started < 15_000, `the stop took ${Date.now() - started} ms`);
	await until(() => !sleeping(), `the stop killed the child's command: ${execSync(`ps -eo pid,ppid,pgid,etime,args | grep '${pattern}' || true`)}`);
});

test("a read-only subagent has no edit or write tool and is told so, also when continued", async () => {
	const isChild = (request) => JSON.stringify(request.messages.find((message) => message.role === "user")?.content ?? "").includes("CHILD-READ");
	const scripts = {
		parent: [
			() => ({ tool: "agent", args: { description: "reader", prompt: "CHILD-READ: look around.", read_only: true } }),
			() => ({ text: "started" }),
			() => ({ tool: "agent_send", args: { id: "a1", message: "And one more look." } }),
		],
		child: [() => ({ tool: "write", args: { path: "written.txt", content: "no" } }), () => ({ text: "looked" }), () => ({ text: "looked again" })],
	};
	const seen = { parent: [], child: [] };
	const route = (request) => {
		const who = isChild(request) ? "child" : "parent";
		seen[who].push(request);
		return scripts[who][seen[who].length - 1]?.() ?? { text: "ok" };
	};
	const { pi } = await session(Array.from({ length: 20 }, () => route));
	await pi.prompt("go", 60_000);
	const until = async (check, what) => {
		const deadline = Date.now() + 20_000;
		while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
		assert.ok(check(), what);
	};
	await until(() => seen.child.length >= 2, "the child ran");
	// Its report arrives before the parent continues it.
	await until(() => seen.parent.some((request) => JSON.stringify(request.messages).includes("Subagent a1 (reader) finished")), "the report arrived");
	await pi.prompt("continue it", 60_000);
	await until(() => seen.child.length >= 3, "the continued child ran");
	// It declares its parent's tools (for the prompt cache), but cannot run edit or write, and its first
	// message tells it so.
	assert.equal(lastToolResult(seen.child[1]), "Tool write not found");
	for (const request of seen.child) {
		const first = JSON.stringify(request.messages.find((message) => message.role === "user")?.content ?? "");
		assert.ok(first.includes("You are read-only: you have no edit or write tool."), "told it is read-only");
		assert.ok(first.includes("The tools edit, write, agent, agent_send, goal_create and goal_update are listed but not available to you"), first);
	}
	// The parent keeps its own.
	const parentNames = seen.parent[0].tools.map((tool) => tool.function?.name ?? tool.name);
	assert.ok(parentNames.includes("edit") && parentNames.includes("write"));
	assert.ok(JSON.stringify(seen.parent[0].tools).includes("a guardrail, not a security sandbox"));
});

test("SIGTERM during a turn: a background command is reported as stopped by the restart, not as failed", async () => {
	const seconds = 900 + (process.pid % 90);
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: `sleep ${seconds}`, run_in_background: true } }),
		() => ({ tool: "bash", args: { command: "sleep 30" } }),
		// After the restart.
		() => ({ text: "noted" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	cleanups.push(model.close, () => agent.cleanup());
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	void pi.prompt("go", 60_000).catch(() => {});
	const deadline = Date.now() + 30_000;
	while (model.requests.length < 2) {
		if (Date.now() > deadline) throw new Error("the foreground command never started");
		await new Promise((done) => setTimeout(done, 100));
	}
	await new Promise((done) => setTimeout(done, 500));
	const exited = new Promise((done) => pi.child.on("exit", done));
	pi.child.kill("SIGTERM");
	await exited;

	const again = startMypi({ agent, extraArgs: ["-c"] });
	cleanups.push(() => again.close());
	await again.request({ type: "get_state" }, 60_000);
	await again.prompt("what happened?", 60_000);
	const seen = JSON.stringify(model.requests.at(-1).messages);
	assert.match(seen, new RegExp(`Background command b1 \\(sleep ${seconds}\\) was stopped when this session restarted`), seen.slice(-2000));
	assert.doesNotMatch(seen, /failed with exit code 137/);
});

test("an end notification still queued when Pi quits is kept and seen once when the session is continued", async () => {
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: "sleep 1; echo queued-note", run_in_background: true } }),
		// The background command ends while this runs, so its notification waits in Pi's queue.
		() => ({ tool: "bash", args: { command: "sleep 30" } }),
		// After the restart.
		() => ({ text: "noted" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	cleanups.push(model.close, () => agent.cleanup());
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	void pi.prompt("go", 60_000).catch(() => {});
	const deadline = Date.now() + 30_000;
	while (model.requests.length < 2) {
		if (Date.now() > deadline) throw new Error("the foreground command never started");
		await new Promise((done) => setTimeout(done, 100));
	}
	await new Promise((done) => setTimeout(done, 2500));
	assert.doesNotMatch(JSON.stringify(model.requests[1].messages), /queued-note\) exited/, "it ended after the foreground command started");
	const exited = new Promise((done) => pi.child.on("exit", done));
	pi.child.kill("SIGTERM");
	await exited;

	const again = startMypi({ agent, extraArgs: ["-c"] });
	cleanups.push(() => again.close());
	await again.request({ type: "get_state" }, 60_000);
	await again.prompt("what happened?", 60_000);
	const seen = JSON.stringify(model.requests.at(-1).messages);
	const note = /Background command b1 \(sleep 1; echo queued-note\) exited with code 0/g;
	assert.equal(seen.match(note)?.length, 1, seen.slice(-2000));
});

test("after a compaction, a file read before it must be read again before an edit", async () => {
	const work = join(tmpdir(), `mypi-guard-compact-${process.pid}`);
	mkdirSync(work, { recursive: true });
	cleanups.push(() => import("node:fs").then((fs) => fs.rmSync(work, { recursive: true, force: true })));
	const file = join(work, "notes.txt");
	writeFileSync(file, "alpha\n");
	const model = await fakeModel([
		() => ({ tool: "read", args: { path: file } }),
		() => ({ text: "read it" }),
		() => ({ text: "SUMMARY" }),
		() => ({ tool: "edit", args: { path: file, edits: [{ oldText: "alpha", newText: "beta" }] } }),
		() => ({ tool: "read", args: { path: file } }),
		() => ({ tool: "edit", args: { path: file, edits: [{ oldText: "alpha", newText: "beta" }] } }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	// Keep almost nothing, so the compaction has the read to summarize.
	writeFileSync(join(agent.agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 } }));
	const pi = startMypi({ agent });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("read the notes", 60_000);
	const compacted = await pi.request({ type: "compact" }, 60_000);
	assert.ok(compacted.summary?.includes("SUMMARY"), JSON.stringify(compacted));
	const calls = toolCalls(await pi.prompt("now change it", 60_000));
	assert.deepEqual(calls.map((call) => [call.name, call.isError]), [["edit", true], ["read", false], ["edit", false]]);
	assert.equal(lastToolResult(model.requests[4]), guardTexts.notRead(file, "edit"));
	assert.equal(readFileSync(file, "utf8"), "beta\n");
});

test("/tasks stop all stops every background command; the model hears of it with the next message, not in a run of its own", async () => {
	const { model, pi } = await session([
		() => ({ tool: "bash", args: { command: "sleep 60", run_in_background: true } }),
		() => ({ tool: "bash", args: { command: "sleep 60", run_in_background: true } }),
		() => ({ text: "started" }),
		() => ({ text: "ok" }),
	]);
	await pi.prompt("go", 60_000);
	const from = pi.events.length;
	const notices = () => pi.events.slice(from).filter((event) => event.type === "extension_ui_request" && event.method === "notify").map((event) => event.message);
	await pi.request({ type: "prompt", message: "/tasks stop all" }, 60_000);
	assert.deepEqual(notices(), ["Stopped b1, b2."]);
	await new Promise((resolve) => setTimeout(resolve, 1_500));
	assert.equal(model.requests.length, 3, "no run started for the stops");
	await pi.prompt("anything running?", 60_000);
	const sent = JSON.stringify(model.requests[3].messages);
	assert.ok(sent.includes("b1") && sent.includes("stopped by the user"), sent.slice(-1500));
	await pi.request({ type: "prompt", message: "/tasks stop all" }, 60_000);
	assert.equal(notices().at(-1), "Nothing is running.");
});
