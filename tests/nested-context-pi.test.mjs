// Nested AGENTS.md files through Pi itself, driven by a scripted model (tests/helpers/fake-model.mjs):
// what the model is sent, across a resume.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeModel, lastToolResult } from "./helpers/fake-model.mjs";
import { makeAgentDir, startMypi } from "./helpers/probe.mjs";
import { toolCalls } from "./helpers/pi-rpc.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

test("a subfolder's AGENTS.md reaches the model with the first file read there, and not again after a resume", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mypi-nested-pi-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	mkdirSync(join(cwd, "pkg", "sub"), { recursive: true });
	writeFileSync(join(cwd, "AGENTS.md"), "ROOT-RULE\n");
	writeFileSync(join(cwd, "pkg", "AGENTS.md"), "PKG-RULE\n");
	writeFileSync(join(cwd, "pkg", "sub", "AGENTS.md"), "SUB-RULE\n");
	for (const name of ["pkg/a.txt", "pkg/b.txt", "pkg/sub/c.txt"]) writeFileSync(join(cwd, name), `${name} body\n`);

	const model = await fakeModel([
		() => ({ tool: "read", args: { path: "pkg/a.txt" } }),
		() => ({ tool: "read", args: { path: "pkg/b.txt" } }),
		() => ({ text: "first done" }),
		() => ({ tool: "read", args: { path: "pkg/sub/c.txt" } }),
		() => ({ text: "second done" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	cleanups.push(model.close, () => agent.cleanup());
	const userFile = join(agent.agentDir, "AGENTS.md");
	writeFileSync(userFile, "USER-RULE\n");

	const first = startMypi({ agent, cwd });
	cleanups.push(() => first.close());
	await first.request({ type: "get_state" }, 60_000);
	assert.deepEqual(toolCalls(await first.prompt("go", 60_000)).map((call) => [call.name, call.isError]), [["read", false], ["read", false]]);
	const system = (request) => request.messages.find((each) => each.role === "system").content;
	assert.ok(system(model.requests[0]).includes("ROOT-RULE"), "Pi loads cwd's own file");
	assert.ok(!system(model.requests[0]).includes("PKG-RULE"), "and not a subfolder's");
	const withPkg = lastToolResult(model.requests[1]);
	assert.ok(withPkg.startsWith("pkg/a.txt body\n"), withPkg);
	assert.ok(withPkg.includes(`<project_instructions path="${join(cwd, "pkg", "AGENTS.md")}">\nPKG-RULE\n`), withPkg);
	assert.ok(!withPkg.includes("SUB-RULE"));
	// The user's own file is named exactly as the system prompt names it.
	assert.ok(system(model.requests[0]).includes(`<project_instructions path="${userFile}">\nUSER-RULE`));
	assert.ok(withPkg.includes(`the user's own instructions file (${userFile}) and`), withPkg);
	assert.equal(lastToolResult(model.requests[2]), "pkg/b.txt body\n", "added once");
	await first.close();

	const second = startMypi({ agent, cwd, extraArgs: ["--continue"] });
	cleanups.push(() => second.close());
	await second.request({ type: "get_state" }, 60_000);
	await second.prompt("again", 60_000);
	const resumed = model.requests[4];
	assert.ok(JSON.stringify(resumed.messages).includes("PKG-RULE"), "the resumed context still holds it");
	const withSub = lastToolResult(resumed);
	assert.ok(withSub.includes("SUB-RULE"), withSub);
	assert.ok(!withSub.includes("PKG-RULE"), "not added again after the resume");
});

test("one result adds at most 32 KiB of instruction files; the rest come with the next access to their folder", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mypi-nested-cap-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	for (const name of ["a", "b", "c"]) {
		mkdirSync(join(cwd, name));
		writeFileSync(join(cwd, name, "AGENTS.md"), `RULE-${name.toUpperCase()}\n${"x".repeat(20 * 1024)}\n`);
		writeFileSync(join(cwd, name, "f.txt"), `${name}\n`);
	}
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: "cat a/f.txt b/f.txt c/f.txt" } }),
		() => ({ tool: "bash", args: { command: "cat b/f.txt" } }),
		() => ({ text: "done" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	cleanups.push(model.close, () => agent.cleanup());
	const pi = startMypi({ agent, cwd });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	const first = lastToolResult(model.requests[1]);
	assert.ok(first.includes("RULE-A") && !first.includes("RULE-B") && !first.includes("RULE-C"), first.slice(0, 300));
	const second = lastToolResult(model.requests[2]);
	assert.ok(second.includes("RULE-B") && !second.includes("RULE-A"), second.slice(0, 300));
});
