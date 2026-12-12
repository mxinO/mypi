// The pure parts of extensions/agent.ts: the concurrency limit and CLI path resolution.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cliPath, slots } from "../extensions/agent-helpers.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function tracked(limit) {
	const queue = slots(limit);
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
