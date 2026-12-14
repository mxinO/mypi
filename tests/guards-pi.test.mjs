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
	assert.match(text, /\n5000\n\n\[Lines 1001-4000 of 5000 omitted above\. Full output: \S+pi-bash-[0-9a-f]{16}\.log\]\n\nCommand exited with code 3$/);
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
	const { readFileSync } = await import("node:fs");
	const saved = readFileSync(match[1], "utf8").split("\n");
	assert.equal(saved.length, 1001);
	assert.equal(saved[499], pad(500));
	assert.ok(Buffer.byteLength(text) < 16 * 1024 + 200, String(Buffer.byteLength(text)));
});
