// The file guard through Pi itself, driven by a scripted model
// (tests/helpers/fake-model.mjs): what reaches the file.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
