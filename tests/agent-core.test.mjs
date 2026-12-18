// The subagent lifecycle (extensions/agent-core.ts) driven with a fake session: every way a run ends
// is reported exactly once, and no message sent to a child is lost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agents, IDLE_MINUTES, TOOL_MINUTES } from "../extensions/agent-core.ts";
import { forkStart, notes } from "../extensions/agent-helpers.ts";

const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

class FakeSession {
	constructor(fresh = true) {
		this.fresh = fresh;
		this.prompts = [];
		this.queue = [];
		this.done = undefined;
		this.result = undefined;
		this.disposed = false;
		this.disposeGate = undefined;
	}
	prompt(text) {
		this.prompts.push(text);
		return new Promise((resolve) => {
			this.done = (last) => {
				if (!this.done) return;
				this.done = undefined;
				this.result = last;
				resolve();
			};
		});
	}
	finish(text = "report") {
		this.done?.({ final: true, stopReason: "stop", text });
	}
	async steer(text) {
		this.queue.push(text);
	}
	waiting() {
		return this.waitingSince;
	}
	async abort() {
		this.done?.(this.abortAs ?? { final: false, stopReason: "aborted", text: "" });
	}
	drain() {
		return this.queue.splice(0);
	}
	last() {
		return this.result;
	}
	file() {
		return undefined;
	}
	async dispose() {
		if (this.disposeGate) await this.disposeGate;
		this.disposed = true;
	}
}

function harness({ limit = 4, open, finish } = {}) {
	const sessions = [];
	const notes = [];
	const saved = [];
	const usage = [];
	let now = 0;
	const state = { stale: false };
	const staleCheck = () => {
		if (state.stale) throw new Error("This extension ctx is stale");
	};
	const backend = {
		open: async (record, hooks) => {
			if (open) return open(record, hooks);
			const session = new FakeSession(record.runs === 1);
			session.hooks = hooks;
			sessions.push(session);
			return session;
		},
		finish: finish ?? (async () => undefined),
		notify: (note) => (staleCheck(), notes.push(note)),
		persist: (record) => (staleCheck(), saved.push({ ...record })),
		changed: () => staleCheck(),
		usage: (record, sum) => (staleCheck(), usage.push({ id: record.id, sum })),
	};
	const agents = new Agents(backend, limit, () => now);
	const record = (id, extra = {}) => ({ id, label: `task ${id}`, task: `do ${id}`, status: "queued", runs: 0, owner: "s", tools: [], ...extra });
	return { agents, sessions, notes, saved, usage, record, state, clock: (ms) => (now += ms) };
}

test("a finished child is reported once, with its report", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	assert.equal(h.agents.get("a1").status, "running");
	assert.deepEqual(h.sessions[0].prompts, ["do a1"]);
	h.sessions[0].finish("all good");
	await settle();
	assert.equal(h.agents.get("a1").status, "done");
	assert.equal(h.notes.length, 1);
	assert.equal(h.notes[0].key, "a1:1");
	assert.match(h.notes[0].text, /^\[Subagent a1 \(task a1\) finished\. Its report follows; it is not a message from the user\.\]\n\nall good$/);
	assert.ok(h.sessions[0].disposed);
});

test("a model error and a failed start are reported as failures", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	h.sessions[0].done({ stopReason: "error", errorMessage: "rate limited", text: "" });
	await settle();
	assert.equal(h.agents.get("a1").status, "failed");
	assert.match(h.notes[0].text, /failed: rate limited\. It may have changed files; agent_send can continue it\.\]$/);

	const broken = harness({ open: async () => Promise.reject(new Error("unknown model x/y")) });
	broken.agents.start(broken.record("a1"));
	await settle();
	assert.equal(broken.agents.get("a1").status, "failed");
	assert.match(broken.notes[0].text, /failed: could not start: unknown model x\/y\./);

	// A fork whose seed is gone never ran: nothing changed, and continuing it would fail the same way.
	const lost = harness({ open: async () => forkStart(true, undefined) });
	lost.agents.start(lost.record("a1"));
	await settle();
	assert.equal(
		lost.notes[0].text,
		"[Subagent a1 (task a1) never started: it was still queued when a restart discarded its copy of this conversation. None of its work was done; if the task is still needed, start a new subagent for it, forked or fresh (a fresh one needs the context restated in its prompt).]",
	);

	// A worktree made before the start failed is cleaned up, or reported when kept.
	const finished = [];
	const tree = harness({ open: async () => Promise.reject(new Error("unknown model x/y")), finish: async (record) => (finished.push(record.id), "KEPT") });
	tree.agents.start(tree.record("a1"));
	await settle();
	assert.deepEqual(finished, ["a1"]);
	assert.match(tree.notes[0].text, /KEPT/);
});

test("a stop by the parent is confirmed by task_stop alone; by the user, by a notification", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	h.agents.start(h.record("a2"));
	await settle();
	assert.equal(await h.agents.stop("a1", "parent"), "stopped");
	await settle();
	assert.equal(h.notes.length, 0);
	h.agents.stop("a2", "user");
	await settle();
	assert.equal(h.agents.get("a2").status, "stopped");
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0].text, /was stopped by the user\. It may have changed files\. Continue it only if the user asks\.\]$/);
	assert.equal(h.agents.stop("a2", "user"), undefined, "a stopped child is not running");
});

test("a parent stop whose call was aborted is reported", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const stopped = h.agents.stop("a1", "parent");
	h.agents.unconfirmed("a1");
	assert.equal(await stopped, "stopped");
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0].text, /^\[Subagent a1 \(task a1\) was stopped\./);
});

test("a stop that loses the race to the final answer reports done, and the report is delivered", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const session = h.sessions[0];
	let open;
	session.disposeGate = new Promise((resolve) => (open = resolve));
	session.finish("the answer");
	await settle(); // the run has its answer and is shutting the session down
	const stopped = h.agents.stop("a1", "parent");
	open();
	assert.equal(await stopped, "done");
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0].text, /the answer$/);
});

test("a steer is read after the current step, and one that arrives as the run ends is not lost", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const session = h.sessions[0];
	assert.equal(h.agents.send("a1", "also check b.ts", false), "steered");
	await settle();
	// The fake session never reads its queue, like a steer landing after the loop's last check.
	session.finish("first answer");
	await settle();
	assert.deepEqual(session.prompts, ["do a1", "also check b.ts"]);
	assert.equal(h.notes.length, 0, "no report until the steer is handled");
	session.finish("final answer");
	await settle();
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0].text, /final answer$/);
});

test("an interrupt abandons the step and handles the message in the same run", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	assert.equal(h.agents.send("a1", "stop that, do c", true), "interrupted");
	await settle();
	const session = h.sessions[0];
	assert.deepEqual(session.prompts, ["do a1", "stop that, do c"]);
	assert.equal(h.agents.get("a1").status, "running");
	session.finish("did c");
	await settle();
	assert.equal(h.notes.length, 1);
	assert.equal(h.agents.get("a1").runs, 1);
});

test("a message to a finished child continues it in a new run with its own report", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	h.sessions[0].finish("one");
	await settle();
	assert.equal(h.agents.send("a1", "now do two", false), "continued");
	await settle();
	assert.equal(h.sessions.length, 2);
	assert.deepEqual(h.sessions[1].prompts, ["now do two"]);
	h.sessions[1].finish("two");
	await settle();
	assert.deepEqual(h.notes.map((note) => note.key), ["a1:1", "a1:2"]);
});

test("a continued child whose conversation was never saved starts over with its task", async () => {
	const h = harness({
		open: async () => {
			const session = new FakeSession(true);
			h.sessions.push(session);
			return session;
		},
	});
	h.agents.start(h.record("a1"));
	await settle();
	await h.agents.stop("a1", "parent");
	h.agents.send("a1", "go on", false);
	await settle();
	assert.deepEqual(h.sessions[1].prompts, ["do a1\n\ngo on"]);
});

test("queued children wait for a slot, read messages when they start, and can be stopped while queued", async () => {
	const h = harness({ limit: 1 });
	h.agents.start(h.record("a1"));
	h.agents.start(h.record("a2"));
	h.agents.start(h.record("a3"));
	await settle();
	assert.equal(h.sessions.length, 1);
	assert.equal(h.agents.get("a2").status, "queued");
	assert.equal(h.agents.send("a2", "extra detail", true), "queued");
	assert.equal(await h.agents.stop("a3", "parent"), "stopped");
	h.sessions[0].finish();
	await settle();
	assert.equal(h.sessions.length, 2, "a3 never opened");
	assert.deepEqual(h.sessions[1].prompts, ["do a2\n\nextra detail"]);
	assert.match(h.notes[0].text, /finished/);
});

test("stall notices: one for an idle child, one for a long tool call, again only after new activity", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const hooks = h.sessions[0].hooks;
	h.clock(IDLE_MINUTES * 60_000 - 1);
	h.agents.tick();
	assert.equal(h.notes.length, 0);
	h.clock(1);
	h.agents.tick();
	h.agents.tick();
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0].text, /no model output or tool activity for 10 minutes \(still running\)\. To intervene, use agent_send with interrupt, or task_stop\.\]$/);
	hooks.toolStart("t1", "bash");
	h.clock(TOOL_MINUTES * 60_000);
	h.agents.tick();
	h.agents.tick();
	assert.equal(h.notes.length, 2);
	assert.match(h.notes[1].text, /has been running bash for 30 minutes/);
	assert.notEqual(h.notes[0].key, h.notes[1].key);
	hooks.toolEnd("t1");
	h.clock(IDLE_MINUTES * 60_000);
	h.agents.tick();
	assert.equal(h.notes.length, 3, "new activity re-arms the idle notice");
});

test("a child waiting for its own background commands is not idle: it gets the long-tool notice", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	h.sessions[0].waitingSince = 0;
	h.clock(IDLE_MINUTES * 60_000);
	h.agents.tick();
	assert.equal(h.notes.length, 0, "no idle notice while it waits");
	h.clock(TOOL_MINUTES * 60_000);
	h.agents.tick();
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0].text, /has been running its background commands for 30 minutes/);
	// The wait ends (a message woke it): that is activity, not ten idle minutes.
	h.sessions[0].waitingSince = undefined;
	h.agents.tick();
	assert.equal(h.notes.length, 1);
	// A new wait gets its own notice.
	h.sessions[0].waitingSince = IDLE_MINUTES * 60_000 + TOOL_MINUTES * 60_000;
	h.clock(TOOL_MINUTES * 60_000);
	h.agents.tick();
	assert.equal(h.notes.length, 2);
});

test("usage is summed per run and reported once", async () => {
	const h = harness();
	h.agents.start(h.record("a1", { model: "p/m" }));
	await settle();
	const hooks = h.sessions[0].hooks;
	hooks.usage({ input: 10, output: 5, cost: { total: 0.5 } });
	hooks.usage({ input: 1, output: 2, cost: { total: 0.25 } });
	h.sessions[0].finish();
	await settle();
	assert.deepEqual(h.usage, [{ id: "a1", sum: { input: 11, output: 7, cost: { total: 0.75 } } }]);
	h.agents.send("a1", "more", false);
	await settle();
	h.sessions[1].hooks.usage({ input: 3, output: 1, cost: { total: 0.1 } });
	h.sessions[1].finish();
	await settle();
	assert.deepEqual(h.usage[1].sum, { input: 3, output: 1, cost: { total: 0.1 } }, "a continued run is not counted twice");
});

test("a shutdown stops children silently; the next start reports them once", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	h.agents.start(h.record("a2"));
	await settle();
	h.sessions[1].finish();
	await settle();
	await h.agents.shutdown();
	assert.equal(h.notes.length, 1, "only a2's report");
	assert.equal(h.agents.get("a1").status, "stopped");
	assert.equal(h.agents.get("a1").restartNotice, true);
	assert.throws(() => h.agents.send("a1", "late", false), /session is closing/);
	await settle();
	assert.equal(h.sessions.length, 2);

	const latest = new Map(h.saved.map((record) => [record.id, record]));
	const next = harness();
	const crashed = { ...h.record("a3"), status: "running", runs: 1 };
	const stale = next.agents.restore([...latest.values(), crashed]);
	assert.deepEqual(stale.map((record) => record.id), ["a1", "a3"]);
	assert.equal(next.agents.get("a3").status, "stopped");
	assert.equal(next.agents.get("a2").status, "done");
	next.agents.restartReported(["a1", "a3"]);
	assert.equal(next.agents.get("a1").restartNotice, false);
	assert.equal(next.agents.nextId(), "a4");
});

test("a message sent while the run is ending continues the child after its report", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const session = h.sessions[0];
	let open;
	session.disposeGate = new Promise((resolve) => (open = resolve));
	session.finish("first");
	await settle();
	assert.equal(h.agents.send("a1", "one more thing", false), "steered");
	open();
	await settle();
	assert.equal(h.notes.length, 1);
	assert.equal(h.agents.get("a1").status, "running");
	assert.deepEqual(h.sessions[1].prompts, ["one more thing"]);
});

test("a stop while the run is ending is not undone by a message sent then; the message goes with the next continuation", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const session = h.sessions[0];
	let open;
	session.disposeGate = new Promise((resolve) => (open = resolve));
	session.finish("first");
	await settle();
	assert.equal(h.agents.send("a1", "one more thing", false), "steered");
	const stopped = h.agents.stop("a1", "user");
	open();
	assert.equal(await stopped, "done");
	await settle();
	assert.equal(h.agents.get("a1").status, "done", "the stop holds");
	assert.equal(h.sessions.length, 1);
	assert.equal(h.agents.send("a1", "and this", false), "continued");
	await settle();
	assert.deepEqual(h.sessions[1].prompts, ["one more thing\n\nand this"]);
});

test("a report cut off at the output limit says so", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	h.sessions[0].done({ final: true, stopReason: "length", text: "half a rep" });
	await settle();
	assert.equal(h.agents.get("a1").status, "done");
	assert.ok(h.notes[0].text.endsWith(`half a rep\n\n${notes.cutOff}`), h.notes[0].text);
});

test("an unknown id is an error naming task_list", () => {
	const h = harness();
	assert.throws(() => h.agents.send("a9", "x", false), /No task a9\. task_list/);
});

test("a stop that arrives after the final answer, before the run notices, still reports done", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	h.sessions[0].finish("late answer");
	const stopped = h.agents.stop("a1", "parent");
	assert.equal(await stopped, "done");
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0].text, /late answer$/);
});

test("a report the parent's shutdown kept back is delivered on the next start", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const session = h.sessions[0];
	let open;
	session.disposeGate = new Promise((resolve) => (open = resolve));
	session.finish("finished during shutdown");
	await settle();
	const closing = h.agents.shutdown();
	open();
	await closing;
	assert.equal(h.notes.length, 0);
	const record = h.agents.get("a1");
	assert.equal(record.status, "done");
	assert.equal(record.restartNotice, false, "it was not stopped");
	assert.match(record.undelivered, /finished during shutdown$/);
	const next = harness();
	const [again] = next.agents.restore([{ ...record }]);
	assert.equal(again.id, "a1");
	next.agents.restartReported(["a1"]);
	assert.equal(next.agents.get("a1").undelivered, undefined);
});

test("a message sent while a failing run ends continues the child once; a failed start is not retried", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const session = h.sessions[0];
	let open;
	session.disposeGate = new Promise((resolve) => (open = resolve));
	session.done({ stopReason: "error", errorMessage: "boom", text: "" });
	await settle();
	h.agents.send("a1", "try again", false);
	open();
	await settle();
	assert.match(h.notes[0].text, /failed: boom/);
	assert.equal(h.sessions.length, 2);
	assert.deepEqual(h.sessions[1].prompts, ["try again"]);

	let opens = 0;
	const broken = harness({ open: async () => (opens++, Promise.reject(new Error("no auth"))) });
	broken.agents.start(broken.record("a1"));
	await settle();
	broken.agents.send("a1", "again", false);
	await settle();
	assert.equal(opens, 2, "one open per agent_send, no loop");
});

test("a backend that throws after the parent closed does not reject", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	const session = h.sessions[0];
	let open;
	session.disposeGate = new Promise((resolve) => (open = resolve));
	await h.agents.shutdown(10); // gives up waiting
	h.state.stale = true; // Pi's context throws once the parent session is gone
	h.sessions[0].hooks.usage({ input: 1 });
	const failures = [];
	process.on("unhandledRejection", (error) => failures.push(error));
	open();
	await settle();
	assert.deepEqual(failures, []);
	assert.equal(h.agents.get("a1").status, "stopped");
});

test("a stop during a tool call is a stop, even when the last message is the tool call", async () => {
	const h = harness();
	h.agents.start(h.record("a1"));
	await settle();
	// Pi can end an aborted turn without an "aborted" message: the last one holds the tool call.
	h.sessions[0].abortAs = { final: false, stopReason: "toolUse", text: "Let me run the build." };
	assert.equal(await h.agents.stop("a1", "parent"), "stopped");
	assert.equal(h.notes.length, 0);
});

test("a forked child's task is marked as its own", async () => {
	const h = harness();
	h.agents.start(h.record("a1", { fork: true }));
	await settle();
	assert.equal(h.sessions[0].prompts[0], "[The conversation above is another agent's, kept for context. You are its subagent: any request above to use subagents is already fulfilled by you. Do only the task below, yourself; you cannot start subagents.]\n\ndo a1");
});

test("ids taken before their children start are never handed out twice", () => {
	const h = harness();
	// Two calls with isolation each take an id, then await git before starting.
	const first = h.agents.nextId();
	const second = h.agents.nextId();
	assert.notEqual(first, second);
	assert.deepEqual([first, second], ["a1", "a2"]);
});

test("a child's task, once sent, is saved as sent before its run ends", async () => {
	const h = harness();
	h.agents.start(h.record("a1", { unsent: true }));
	await settle();
	assert.equal(h.agents.get("a1").status, "running");
	// A crash now restores the last saved record: it must not send the task again.
	assert.equal(h.saved.at(-1).unsent, undefined);
});
