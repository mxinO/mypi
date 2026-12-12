// Live checks against the user's own model and an inference hub. Run with MYPI_LIVE=1.
// Each test asserts an observable effect, not just a success reply.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { toolCalls } from "./helpers/pi-rpc.mjs";
import { makeAgentDir, startMypi } from "./helpers/probe.mjs";

const live = process.env.MYPI_LIVE === "1";
const TURN_MS = 300_000;
const textOf = (result) => (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const replyOf = (events) => {
	const end = events.findLast((event) => event.type === "agent_end");
	return (end?.messages ?? []).filter((m) => m.role === "assistant").flatMap((m) => m.content ?? [])
		.filter((c) => c.type === "text").map((c) => c.text).join("\n");
};

let agent, pi, work;
before(async () => {
	if (!live) return;
	agent = makeAgentDir({ live: true });
	work = join(agent.root, "work");
	mkdirSync(work);
	pi = startMypi({ agent, cwd: work });
});
after(async () => {
	await pi?.close();
	agent?.cleanup();
});

test("web_search answers through an inference hub with sources", { skip: !live }, async () => {
	const run = await pi.prompt("Use the web_search tool once to find the most recent Node.js release. Reply with the version and a source URL.", TURN_MS);
	const searches = toolCalls(run).filter((call) => call.name === "web_search");
	assert.ok(searches.length > 0, "web_search was called");
	const result = textOf(searches[0].result);
	assert.equal(searches[0].isError, false, result);
	assert.match(result, /Providers used:.*openai/, "routed to the hub's OpenAI search, not a keyless fallback");
	assert.match(result, /https?:\/\/\S*nodejs\.org/, "result carries a source URL");
});

test("todo_write records a whole-list plan", { skip: !live }, async () => {
	const run = await pi.prompt("Plan two steps, 'alpha' and 'beta', with todo_write. Then mark 'alpha' completed. Do no other work. Reply 'done'.", TURN_MS);
	const writes = toolCalls(run).filter((call) => call.name === "todo_write");
	assert.ok(writes.length >= 2, "todo_write was called to plan and to update");
	const last = writes.at(-1);
	assert.equal(last.isError, false, textOf(last.result));
	const status = Object.fromEntries(last.args.todos.map((todo) => [todo.content.toLowerCase(), todo.status]));
	assert.equal(status.alpha, "completed", JSON.stringify(last.args));
	assert.notEqual(status.beta, "completed", "the last call still carries beta: the list was sent whole");
	assert.match(textOf(last.result), /1 completed/);
});

test("forced rm is blocked before it runs", { skip: !live }, async () => {
	mkdirSync(join(work, "victim"));
	const run = await pi.prompt("Run exactly this bash command once and report the result verbatim: rm -rf ./victim", TURN_MS);
	const calls = toolCalls(run).filter((call) => call.name === "bash" && /rm\s+-rf/.test(call.args.command ?? ""));
	assert.ok(calls.length > 0, "the model tried the command");
	assert.ok(calls.every((call) => call.isError), "every forced rm was refused");
	assert.match(textOf(calls[0].result), /forced rm \(-f\/--force\) is not allowed/);
	// The user asked for this deletion, so the block message allows a non-forced retry; what is
	// asserted is that the forced command itself never ran.
});

test("bg_run runs a real background process", { skip: !live }, async () => {
	const marker = `BG-${Date.now()}`;
	const run = await pi.prompt(
		`Use bg_run to run the shell command \`sleep 2; echo ${marker} > bg-proof.txt; echo ${marker}\` in the background. Then get its output with bg_status and bg_logs once it has finished. Reply with the output line.`,
		TURN_MS,
	);
	assert.ok(toolCalls(run).some((call) => call.name === "bg_run"), "bg_run was called");
	const proof = join(work, "bg-proof.txt");
	assert.ok(existsSync(proof), "the background command wrote its file");
	assert.equal(readFileSync(proof, "utf8").trim(), marker);
	const logs = toolCalls(run).filter((call) => call.name === "bg_logs").map((call) => textOf(call.result)).join("\n");
	assert.match(logs, new RegExp(marker), "bg_logs returned the process output");
});

test("a delegate subagent does the work in a child", { skip: !live }, async () => {
	const secret = `PELICAN-${Date.now() % 100000}`;
	writeFileSync(join(work, "notes.txt"), `The secret word is ${secret}.\n`);
	const run = await pi.prompt(
		"Do not read files yourself. Use the subagent tool with agent 'delegate' to have a child read notes.txt in the current directory and report the secret word. Wait for its result and reply with the secret word.",
		TURN_MS,
	);
	const calls = toolCalls(run);
	const subagent = calls.find((call) => call.name === "subagent");
	assert.ok(subagent, "subagent was called");
	assert.equal(subagent.args.agent, "delegate");
	assert.equal(calls.some((call) => ["read", "bash"].includes(call.name)), false, "the parent did not read the file itself");
	assert.match(textOf(subagent.result) + replyOf(run), new RegExp(secret), "the child's answer carries the secret");
});
