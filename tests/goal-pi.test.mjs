// goal_update through Pi itself, driven by a scripted model (tests/helpers/fake-model.mjs): the tool
// list a request carries never changes across a goal, and without a goal the tool refuses.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { GOAL_KIND, goalTexts } from "../extensions/goal-core.ts";
import { fakeModel, lastToolResult } from "./helpers/fake-model.mjs";
import { makeAgentDir, startMypi } from "./helpers/probe.mjs";
import { toolCalls } from "./helpers/pi-rpc.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

const toolNames = (request) => (request.tools ?? []).map((tool) => tool.function?.name ?? tool.name).sort();

test("goal_update is offered in every request, goal or not, and refuses without a goal", async () => {
	const model = await fakeModel([
		// Before any goal: the call is refused.
		() => ({ tool: "goal_update", args: { status: "complete", summary: "nothing" } }),
		() => ({ text: "no goal yet" }),
		// The goal's first turn: mark it complete.
		() => ({ tool: "goal_update", args: { status: "complete", summary: "done, checked" } }),
		() => ({ text: "goal done" }),
		// After the goal: still offered.
		() => ({ text: "after" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);

	const first = toolCalls(await pi.prompt("hi", 60_000));
	assert.deepEqual(first.map((call) => [call.name, call.isError]), [["goal_update", true]]);
	assert.equal(lastToolResult(model.requests[1]), goalTexts.noGoal);

	// RPC: setting the goal starts no run; the next prompt carries it.
	await pi.request({ type: "prompt", message: "/goal write the report" });
	const during = toolCalls(await pi.prompt("go", 60_000));
	assert.deepEqual(during.map((call) => [call.name, call.isError]), [["goal_update", false]]);
	assert.equal(lastToolResult(model.requests[3]), goalTexts.marked("complete"), "the goal was completed");
	const sessions = join(agent.root, "sessions");
	const entries = readdirSync(sessions, { recursive: true })
		.filter((name) => String(name).endsWith(".jsonl"))
		.flatMap((name) => readFileSync(join(sessions, String(name)), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
	const saved = entries.filter((entry) => entry.type === "custom" && entry.customType === GOAL_KIND).at(-1)?.data;
	assert.equal(saved?.status, "complete", "the session records the goal as complete");
	await pi.prompt("thanks", 60_000);

	assert.equal(model.requests.length, 5);
	const tools = model.requests.map(toolNames);
	assert.ok(tools[0].includes("goal_update") && tools[0].includes("goal_create"));
	for (const each of tools) assert.deepEqual(each, tools[0], "the tool list never changed");
	assert.deepEqual(
		model.requests.map((request) => JSON.stringify(request.tools)),
		Array(5).fill(JSON.stringify(model.requests[0].tools)),
		"tool declarations are byte-identical, so the cached prefix holds",
	);
});

test("pausing or clearing a goal the model has seen tells it, and a resume restates the goal", async () => {
	const model = await fakeModel([
		// The goal's first turn: a command that runs while the user pauses the goal.
		() => ({ tool: "bash", args: { command: "sleep 2" } }),
		() => ({ text: "stopping" }),
		// After /goal resume, the host's next prompt; then the goal's next lap, cleared mid-command.
		() => ({ text: "resumed" }),
		() => ({ tool: "bash", args: { command: "sleep 2" } }),
		() => ({ text: "stopping again" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	const said = (request, text) => JSON.stringify(request.messages).split(JSON.stringify(text).slice(1, -1)).length - 1;
	const until = async (what, done) => {
		const deadline = Date.now() + 30_000;
		while (!done()) {
			if (Date.now() > deadline) throw new Error(`${what} never happened`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	const commandStarted = (begin) => () => pi.events.some((event, at) => at >= begin && event.type === "tool_execution_start");

	await pi.request({ type: "prompt", message: "/goal write the report" });
	let begin = pi.events.length;
	const run = pi.prompt("go", 60_000);
	await until("the first command", commandStarted(begin));
	await pi.request({ type: "prompt", message: "/goal pause" });
	await run;
	assert.equal(said(model.requests[0], goalTexts.paused), 0);
	assert.equal(said(model.requests[1], goalTexts.paused), 1, "the pause reached the model at its next step");

	// RPC: a resume starts no turn; the host's next prompt restates the goal after the pause note.
	await pi.request({ type: "prompt", message: "/goal resume" });
	begin = pi.events.length;
	await pi.request({ type: "prompt", message: "back" });
	await until("the goal's next lap", commandStarted(begin));
	const first = goalTexts.first("write the report");
	assert.equal(said(model.requests[2], first), 2, "the goal was restated after the pause");
	await pi.request({ type: "prompt", message: "/goal clear" });
	await until("the last request", () => model.requests.length === 5);
	assert.equal(said(model.requests[4], goalTexts.cleared), 1, "the clear reached the model at its next step");
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(model.requests.length, 5, "no goal turn ran after the clear");
});

test("a continuation lap's message carries its lap number, so a host can tell laps apart", async () => {
	const model = await fakeModel([
		() => ({ text: "working on it" }),
		() => ({ tool: "goal_update", args: { status: "complete", summary: "done, checked" } }),
		() => ({ text: "goal done" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.request({ type: "prompt", message: "/goal write the report" });
	await pi.prompt("go", 60_000);
	// The lap runs on after the prompt's first settle point; wait for it.
	const deadline = Date.now() + 30_000;
	while (model.requests.length < 3 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
	await new Promise((done) => setTimeout(done, 1_000));
	assert.equal(model.requests.length, 3, "one continuation lap ran");
	const sessions = join(agent.root, "sessions");
	const entries = readdirSync(sessions, { recursive: true })
		.filter((name) => String(name).endsWith(".jsonl"))
		.flatMap((name) => readFileSync(join(sessions, String(name)), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
	const laps = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "mypi-goal-message").map((entry) => entry.details?.lap);
	assert.deepEqual(laps, [undefined, 1], "the first announcement has no lap; the continuation is lap 1");
});

test("with MYPI_GOAL_LAP_RUNS=1 each lap is a run of its own, started by its continuation message", async () => {
	const model = await fakeModel([
		() => ({ text: "working on it" }),
		() => ({ tool: "goal_update", args: { status: "complete", summary: "done, checked" } }),
		() => ({ text: "goal done" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent, env: { MYPI_GOAL_LAP_RUNS: "1" } });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.request({ type: "prompt", message: "/goal write the report" });
	await pi.prompt("go", 60_000);
	const deadline = Date.now() + 30_000;
	const settled = () => pi.events.filter((event) => event.type === "agent_settled");
	while (settled().length < 2 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
	await new Promise((done) => setTimeout(done, 1_000));
	assert.equal(model.requests.length, 3, "one lap ran");
	assert.equal(settled().length, 2, "the first run settled, then the lap ran as a second run");
	const second = pi.events.findIndex((event) => event.type === "agent_settled");
	const lapStart = pi.events.slice(second).find((event) => event.type === "message_end" && event.message?.role === "custom");
	assert.equal(lapStart?.message?.customType, "mypi-goal-message");
	assert.equal(lapStart?.message?.details?.lap, 1);
	assert.equal(lastToolResult(model.requests[2]), goalTexts.marked("complete"));
});

test("with MYPI_GOAL_LAP_RUNS=1 an aborted run starts no lap", async () => {
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: "sleep 20" } }),
		() => ({ text: "should not run" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent, env: { MYPI_GOAL_LAP_RUNS: "1" } });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.request({ type: "prompt", message: "/goal write the report" });
	await pi.request({ type: "prompt", message: "go" });
	const deadline = Date.now() + 30_000;
	while (!pi.events.some((event) => event.type === "tool_execution_start") && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
	await pi.request({ type: "abort" });
	await new Promise((done) => setTimeout(done, 2_000));
	assert.equal(model.requests.length, 1, "no lap after the abort");
	assert.equal(pi.events.filter((event) => event.type === "agent_settled").length, 1);
});

// Codex's create_goal: the model sets a goal when the user asks it to. Without this, "set a clear goal"
// in a message did nothing the harness would keep, and only /goal could start one.
test("goal_create sets the goal the user asked for, which the loop then keeps; a second is refused", async () => {
	const model = await fakeModel([
		() => ({ tool: "goal_create", args: { objective: "  make parity verified; done when the tests pass  " } }),
		// The next step carries the goal as a hidden steer; a second goal is refused while it is active.
		() => ({ tool: "goal_create", args: { objective: "something else" } }),
		() => ({ text: "working on it" }),
		// The loop's next lap: the goal is still active, so it continues; complete it.
		() => ({ tool: "goal_update", args: { status: "complete", summary: "tests pass" } }),
		() => ({ text: "done" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	const pi = startMypi({ agent });
	cleanups.push(model.close, () => agent.cleanup(), () => pi.close());
	await pi.request({ type: "get_state" }, 60_000);

	const first = pi.events.length;
	await pi.prompt("set a goal: make parity verified, done when the tests pass", 60_000);
	// The loop's lap runs on after the prompt's first settle point; wait for it to finish.
	const deadline = Date.now() + 30_000;
	while (model.requests.length < 5 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
	await new Promise((done) => setTimeout(done, 1_000));
	const calls = toolCalls(pi.events.slice(first));
	assert.deepEqual(calls.map((call) => [call.name, call.isError]), [["goal_create", false], ["goal_create", true], ["goal_update", false]]);
	assert.equal(lastToolResult(model.requests[1]), goalTexts.created);
	assert.equal(lastToolResult(model.requests[2]), goalTexts.exists("make parity verified; done when the tests pass"));
	const steered = model.requests[2].messages.map((message) => typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join(""));
	assert.ok(steered.some((text) => text.startsWith("[Goal set by the user]") && text.includes("make parity verified")), "the goal reached the model");
	assert.ok(model.requests[3].messages.some((message) => JSON.stringify(message.content).includes("[Goal, lap 1")), "the loop kept it going");

	const sessions = join(agent.root, "sessions");
	const goals = readdirSync(sessions, { recursive: true })
		.filter((name) => String(name).endsWith(".jsonl"))
		.flatMap((name) => readFileSync(join(sessions, String(name)), "utf8").trim().split("\n").map((line) => JSON.parse(line)))
		.filter((entry) => entry.type === "custom" && entry.customType === GOAL_KIND).map((entry) => entry.data);
	assert.equal(goals[0]?.objective, "make parity verified; done when the tests pass");
	assert.equal(goals[0]?.status, "active");
	assert.equal(goals.at(-1)?.status, "complete");
	const shown = pi.events.filter((event) => event.type === "extension_ui_request" && event.method === "notify").map((event) => event.message);
	assert.ok(shown.some((text) => text.startsWith("The model set a goal at your request")), shown.join("\n"));
});

// In-process cases, on a stub Pi (tests/helpers/fake-pi.mjs): the moments a real Pi cannot be held in.
import { fakePi } from "./helpers/fake-pi.mjs";
// Imported once the helper resolves Pi's packages.
const { registerGoal } = await import("../extensions/goal.ts");

async function goalStub(options = {}) {
	const stub = fakePi(options);
	registerGoal(stub.pi, { busy: () => ({ others: 0, commands: [], scheduled: [] }), child: () => false });
	await stub.emit("session_start", { reason: options.reason ?? "startup" });
	const saved = () => stub.entries.filter((entry) => entry.type === "custom" && entry.customType === GOAL_KIND).at(-1)?.data;
	return { ...stub, saved };
}

test("a goal set during a run and cleared before the model saw it is still called off", async () => {
	const stub = await goalStub({ mode: "rpc", entries: [{ type: "message", message: { role: "user" } }] });
	await stub.emit("agent_start");
	stub.state.idle = false;
	await stub.command("goal", "write the report");
	await stub.command("goal", "clear");
	assert.deepEqual(
		stub.sent.map((each) => [each.message.content, each.options.deliverAs]),
		[
			[goalTexts.first("write the report"), "steer"],
			[goalTexts.cleared, "steer"],
		],
	);
});

test("Esc pauses the goal; only a command's abort right after it undoes the pause", async () => {
	const stub = await goalStub();
	await stub.command("goal", "write the report");
	await stub.emit("agent_start");
	await stub.emit("agent_settled", { aborted: true });
	await stub.emit("session_before_compact");
	assert.equal(stub.saved().status, "active", "/compact's own abort");
	await stub.emit("agent_start");
	await stub.emit("agent_settled", { aborted: true });
	await new Promise((done) => setTimeout(done, 1100));
	await stub.emit("session_before_compact");
	assert.deepEqual([stub.saved().status, stub.saved().reason], ["paused", "paused by Esc"], "Esc, then /compact typed later");
});

test("a session restored with another session's active goal (pi --fork) pauses it", async () => {
	const goal = (owner) => ({ type: "custom", customType: GOAL_KIND, data: { goalId: "g1", objective: "o", status: "active", laps: 2, updatedAt: 1, ...(owner ? { owner } : {}) } });
	const forked = await goalStub({ entries: [goal("parent")] });
	assert.deepEqual([forked.saved().status, forked.saved().owner], ["paused", forked.sessionId]);
	for (const owner of ["session-1", undefined]) {
		const own = await goalStub({ sessionId: "session-1", entries: [goal(owner)] });
		assert.equal(own.saved().status, "active", `owner ${owner}`);
	}
});

test("a goal set in the TUI before the session has a message, with no run started, warns that a quit loses it", async () => {
	const stub = await goalStub();
	stub.state.idle = false; // a compaction
	await stub.command("goal", "write the report");
	assert.deepEqual(
		stub.notices.filter((each) => each.level === "warning"),
		[{ text: "Pi saves this session with its first message: quitting before then loses this goal.", level: "warning" }],
	);
	stub.state.idle = true; // the run it starts saves the session
	await stub.command("goal", "another");
	assert.equal(stub.notices.filter((each) => each.level === "warning").length, 1);
});

// Seen live: three "still waiting for the job" replies an hour apart, each after a subagent's report,
// blocked a goal whose agent was working the whole time.
async function busyGoal() {
	const busy = { others: 0, commands: [], scheduled: [] };
	const stub = fakePi();
	registerGoal(stub.pi, { busy: () => busy, child: () => false });
	await stub.emit("session_start", { reason: "startup" });
	await stub.command("goal", "ship the fix");
	// The loop's goal entries are returned for Pi to save, not saved by the extension.
	let goal = stub.entries.filter((entry) => entry.type === "custom" && entry.customType === GOAL_KIND).at(-1)?.data;
	const run = async (tools = 0) => {
		await stub.emit("agent_start");
		for (let i = 0; i < tools; i++) await stub.emit("tool_execution_start");
		const result = await stub.emit("agent_before_settle", { entries: [], outcome: "ok" });
		goal = result?.entries?.filter((entry) => entry.customType === GOAL_KIND).at(-1)?.data ?? goal;
	};
	return { busy, run, saved: () => goal };
}

test("no run counts as idle while a background command is running", async () => {
	const { busy, run, saved } = await busyGoal();
	// A new job each time, as live: each one is named to the model once, and that run used to count.
	for (let i = 0; i < 5; i++) {
		busy.commands = [`b${i} (the e2e job)`];
		await run(0);
	}
	assert.equal(saved().status, "active");
	busy.commands = [];
	for (let i = 0; i < 3; i++) await run(0);
	assert.equal(saved().status, "blocked", "with nothing running, idle runs still block it");
});

test("a run that used tools resets the idle count even when a subagent kept the loop from counting it", async () => {
	const { busy, run, saved } = await busyGoal();
	for (let i = 0; i < 2; i++) {
		await run(0);
		busy.others = 1;
		await run(14);
		busy.others = 0;
	}
	await run(0);
	assert.equal(saved().status, "active");
});
