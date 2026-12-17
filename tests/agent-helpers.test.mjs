// The pure helpers of the subagent extension.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cliPath, cut, dedupe, firstMessage, forkSeed, forkStart, forkTask, KIND, leadNote, notes, REPORT_LIMIT, slots, subagentModels } from "../extensions/agent-helpers.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function tracked(limit) {
	const { acquire, release } = slots(limit);
	const queue = async (signal, run, dropped) => {
		if (!(await acquire(signal))) return dropped();
		try {
			return await run();
		} finally {
			release();
		}
	};
	let running = 0;
	let peak = 0;
	const gates = [];
	const start = (signal) =>
		queue(signal, async () => {
			running++;
			peak = Math.max(peak, running);
			await new Promise((resolve) => gates.push(resolve));
			running--;
			return "done";
		}, () => "dropped");
	return { start, gates, peak: () => peak, running: () => running };
}

test("slots never run more than the limit, even when a new task arrives as one ends", async () => {
	const q = tracked(2);
	const results = [q.start(), q.start(), q.start()];
	await tick();
	assert.equal(q.running(), 2);
	q.gates.shift()();
	results.push(q.start()); // arrives in the same tick the freed slot is handed over
	for (let i = 0; i < 10; i++) {
		await tick();
		q.gates.shift()?.();
	}
	assert.deepEqual(await Promise.all(results), ["done", "done", "done", "done"]);
	assert.equal(q.peak(), 2);
});

test("a task aborted while waiting is dropped and frees nothing", async () => {
	const q = tracked(1);
	const first = q.start();
	const controller = new AbortController();
	const waiting = q.start(controller.signal);
	const third = q.start();
	await tick();
	controller.abort();
	assert.equal(await waiting, "dropped");
	q.gates.shift()();
	await tick();
	q.gates.shift()();
	assert.deepEqual(await Promise.all([first, third]), ["done", "done"]);
	assert.equal(q.peak(), 1);
});

test("an already aborted task is dropped even with a free slot", async () => {
	const q = tracked(1);
	assert.equal(await q.start(AbortSignal.abort()), "dropped");
	assert.equal(q.peak(), 0);
});

test("CLI paths resolve like Pi's resolvePath", () => {
	assert.equal(cliPath("ext.ts", "/work", "/home/u"), "/work/ext.ts");
	assert.equal(cliPath("/abs/ext.ts", "/work", "/home/u"), "/abs/ext.ts");
	assert.equal(cliPath("~/ext.ts", "/work", "/home/u"), "/home/u/ext.ts");
	assert.equal(cliPath("~", "/work", "/home/u"), "/home/u");
	assert.equal(cliPath("file:///abs/ext.ts", "/work", "/home/u"), "/abs/ext.ts");
	for (const source of ["npm:pkg", "git:github.com/x/y", "github:x/y", "https://x/y", "ssh://x", "builtin:mcp"]) {
		assert.equal(cliPath(source, "/work", "/home/u"), source);
	}
});

// Pi's convertToLlm, as far as summaries go.
const toLlm = (messages) => messages.map((message) => ({ role: "user", content: [{ type: "text", text: `SUMMARY:${message.summary}` }] }));

test("a fork starts before the message holding the call, without notifications, summaries kept", () => {
	const call = { role: "assistant", content: [{ type: "text", text: "starting" }, { type: "toolCall", id: "c2", name: "agent" }] };
	const messages = [
		{ role: "compactionSummary", summary: "earlier work", timestamp: 1 },
		{ role: "user", content: "fact: the code word is HERON" },
		{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read" }] },
		{ role: "toolResult", toolCallId: "c1", content: [] },
		{ role: "custom", customType: KIND, content: "[Subagent a1 finished.]", details: { key: "a1:1" } },
		call,
		{ role: "toolResult", toolCallId: "c2", content: [] },
	];
	const seed = forkSeed(messages, "c2", toLlm);
	assert.deepEqual(seed.map((message) => message.role), ["custom", "user", "assistant", "toolResult"]);
	assert.deepEqual(seed[0].content, [{ type: "text", text: "SUMMARY:earlier work" }]);
	assert.equal(seed[0].display, false);
	assert.ok(!seed.includes(call));
	// An unknown call id keeps everything (still without notifications).
	assert.equal(forkSeed(messages, "zz", toLlm).length, messages.length - 1);
});

test("a fork started from a nested call (codemode) starts before the message holding the outer call", () => {
	const outer = { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "codemode" }] };
	const messages = [{ role: "user", content: "go" }, outer, { role: "toolResult", toolCallId: "c2", content: [] }];
	assert.deepEqual(forkSeed(messages, "c2/1", toLlm).map((message) => message.role), ["user"]);
	// Only a nested id of that call: "c20" is another call.
	assert.equal(forkSeed(messages, "c20", toLlm).length, 3);
});

test("dedupe keeps the latest copy of each notification and leaves other messages alone", () => {
	const note = (key) => ({ role: "custom", customType: KIND, content: key, details: { key } });
	const user = { role: "user", content: "hi" };
	assert.equal(dedupe([user, note("a1:1"), note("a2:1")]), undefined);
	const latest = note("a1:1");
	const kept = dedupe([user, note("a1:1"), note("a2:1"), latest]);
	assert.deepEqual(kept.map((message) => message.content), ["hi", "a2:1", "a1:1"]);
	assert.equal(kept.at(-1), latest, "the trailing message stays");
});

test("long reports are cut with a pointer to the rest", () => {
	assert.equal(cut("short", "/f.jsonl"), "short");
	const long = "x".repeat(REPORT_LIMIT + 5);
	assert.match(cut(long, "/f.jsonl"), /x\n\n\[Report cut at 20000 characters; the rest is in session file \/f\.jsonl\.\]$/);
	assert.match(cut(long, undefined), /ask it with agent_send for the rest\.\]$/);
	assert.equal(cut(long, "/f").indexOf("\n\n[Report cut"), REPORT_LIMIT);
});

test("subagent models come from settings: ids or { id, note }, invalid and repeated entries dropped", () => {
	assert.deepEqual(subagentModels({}), []);
	assert.deepEqual(subagentModels({ subagents: { models: "p/m" } }), []);
	assert.deepEqual(
		subagentModels({ subagents: { models: ["p/a", { id: "p/b", note: " fast " }, { id: "p/c", note: "" }, { note: "x" }, 3, " ", "p/a"] } }),
		[{ id: "p/a" }, { id: "p/b", note: "fast" }, { id: "p/c" }],
	);
	assert.deepEqual(subagentModels({ subagents: { models: [" p/d ", "p/d"] } }), [{ id: "p/d" }]);
});

test("the others line counts subagents and background commands", () => {
	assert.equal(notes.others(2, 0), "2 other subagents are still running.");
	assert.equal(notes.others(1, 0), "1 other subagent is still running.");
	assert.equal(notes.others(0, 1), "1 background command is still running.");
	assert.equal(notes.others(1, 2), "1 other subagent and 2 background commands are still running.");
});

test("a child sharing its parent's prompt is told so at the start of its first message", () => {
	assert.equal(
		leadNote(false, "NOTE.", ["agent", "agent_send", "goal_create", "goal_update"]),
		"[Harness note. The system prompt above is shared with the agent that started you and was written for that agent. You are its subagent, so where this note and the system prompt differ, follow this note. NOTE. The tools agent, agent_send, goal_create and goal_update are listed but not available to you: any call to them fails, so do the work yourself.]",
	);
	assert.equal(
		leadNote(true, "NOTE.", ["agent", "agent_send"]),
		"[Harness note. The conversation above belongs to another agent and is kept only for context; the system prompt was written for that agent too. You are its subagent, so where this note and the system prompt differ, follow this note. Any request above to use subagents was already met by starting you. NOTE. Do only the task below, yourself. The tools agent and agent_send are listed but not available to you: any call to them fails.]",
	);
	// No tools sentence without tools; one tool is named alone.
	assert.ok(leadNote(false, "NOTE.", []).endsWith("follow this note. NOTE.]"));
	assert.ok(leadNote(true, "NOTE.", []).endsWith("Do only the task below, yourself.]"));
	assert.ok(leadNote(false, "NOTE.", ["agent"]).includes(" The tools agent are listed"));
	// The lead replaces the fork framing; without one, the task is as before.
	assert.equal(firstMessage("TASK", true, "[LEAD]"), "[LEAD]\n\nTASK");
	assert.equal(firstMessage("TASK", false, "[LEAD]"), "[LEAD]\n\nTASK");
	assert.equal(firstMessage("TASK", true, undefined), forkTask("TASK"));
	assert.equal(firstMessage("TASK", false, undefined), "TASK");
});

test("a new fork whose starting conversation is gone fails instead of starting empty", () => {
	const seed = [{ role: "user", content: "go" }];
	assert.equal(forkStart(true, seed), seed);
	assert.deepEqual(forkStart(false, undefined), []);
	assert.throws(() => forkStart(true, undefined), {
		message: "the conversation it was forked from was lost in a restart before it started; start a new subagent instead",
	});
});
