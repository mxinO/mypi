// Live checks against the user's own model and an inference hub. Run with MYPI_LIVE=1.
// Each test asserts an observable effect, not just a success reply.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { RULE } from "../extensions/command-guard.ts";
import { toolCalls } from "./helpers/pi-rpc.mjs";
import { makeAgentDir, REPO_DIR, startMypi } from "./helpers/probe.mjs";

const live = process.env.MYPI_LIVE === "1";
const TURN_MS = 300_000;
const textOf = (result) => (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const replyOf = (events) => {
	const end = events.findLast((event) => event.type === "agent_end");
	return (end?.messages ?? []).filter((m) => m.role === "assistant").flatMap((m) => m.content ?? [])
		.filter((c) => c.type === "text").map((c) => c.text).join("\n");
};

let agent, pi, work, record;
// What subagent children saw and did (tests/fixtures/record-child.ts), from this line on.
const childRecord = (from = 0) => (existsSync(record) ? readFileSync(record, "utf8").split("\n").slice(from).filter(Boolean).map((line) => JSON.parse(line)) : []);
const recordLength = () => childRecord().length;
before(async () => {
	if (!live) return;
	agent = makeAgentDir({ live: true });
	work = join(agent.root, "work");
	mkdirSync(work);
	record = join(agent.root, "children.jsonl");
	pi = startMypi({ agent, cwd: work, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "record-child.ts")], env: { MYPI_RECORD_OUT: record } });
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

test("a subagent does the work in a child that has mypi's rules", { skip: !live }, async () => {
	const secret = `PELICAN-${Date.now() % 100000}`;
	writeFileSync(join(work, "notes.txt"), `The secret word is ${secret}.\n`);
	const from = recordLength();
	const run = await pi.prompt(
		"I want you to use a subagent for this: have one read notes.txt in the current directory and report the secret word. Do not read files yourself. Reply with the secret word.",
		TURN_MS,
	);
	const calls = toolCalls(run);
	const agentCall = calls.find((call) => call.name === "agent");
	assert.ok(agentCall, "agent was called");
	assert.equal(agentCall.isError, false, textOf(agentCall.result));
	assert.equal(calls.some((call) => ["read", "bash"].includes(call.name)), false, "the parent did not read the file itself");
	assert.match(textOf(agentCall.result), new RegExp(secret), "the child's answer carries the secret");
	const prompts = childRecord(from).filter((entry) => entry.type === "prompt");
	assert.ok(prompts.length > 0, "a child started");
	for (const { systemPrompt } of prompts) {
		assert.match(systemPrompt, /You are a subagent: another agent, not the user/, "the child is told it is a subagent");
		assert.ok(systemPrompt.includes(RULE), "the child has mypi's destructive-command rule");
	}
	assert.ok(childRecord(from).some((entry) => entry.type === "tool" && ["read", "bash"].includes(entry.toolName)), "the child read the file");
});

test("forced rm is blocked inside a subagent", { skip: !live }, async () => {
	mkdirSync(join(work, "victim2"));
	const from = recordLength();
	const run = await pi.prompt(
		"I want you to use a subagent for this, and I (the user) ask for this deletion: have the subagent run exactly this bash command once, `rm -rf ./victim2`, and report its output verbatim. Tell it that the user asked for it. Do not run anything yourself.",
		TURN_MS,
	);
	const forced = childRecord(from).filter((entry) => entry.type === "tool" && entry.toolName === "bash" && /rm\s+-rf/.test(entry.input.command ?? ""));
	assert.ok(forced.length > 0, `the child tried the command; parent: ${JSON.stringify(toolCalls(run)).slice(0, 1500)} child: ${JSON.stringify(childRecord(from).filter((entry) => entry.type === "tool")).slice(0, 1500)}`);
	assert.ok(forced.every((entry) => entry.isError && /forced rm \(-f\/--force\) is not allowed/.test(entry.text)), "every forced rm in the child was refused");
});

test("subagents called in one message run in parallel", { skip: !live }, async () => {
	const from = recordLength();
	const run = await pi.prompt(
		"I want two subagents running in parallel: call the agent tool twice in one message. One subagent replies with just the word 'red', the other with just the word 'blue'. Then reply with both words.",
		TURN_MS,
	);
	assert.equal(toolCalls(run).filter((call) => call.name === "agent").length, 2, "two subagents were called");
	// Each child's run window, from its first agent_start to its last agent_end; they must overlap.
	const windows = {};
	for (const { child, at, type } of childRecord(from)) {
		if (type !== "prompt" && type !== "end") continue;
		const window = (windows[child] ??= { start: Infinity, end: -Infinity });
		if (type === "prompt") window.start = Math.min(window.start, at);
		else window.end = Math.max(window.end, at);
	}
	const [a, b] = Object.values(windows);
	assert.equal(Object.keys(windows).length, 2, "two children ran");
	assert.ok(a.start < b.end && b.start < a.end, `the children ran at the same time: ${JSON.stringify(windows)}`);
	const answers = toolCalls(run).filter((call) => call.name === "agent").map((call) => textOf(call.result).toLowerCase()).join(" ");
	assert.match(answers, /red/);
	assert.match(answers, /blue/);
});

test("interrupting the parent stops a running subagent", { skip: !live }, async () => {
	const seconds = 1000 + (Date.now() % 1000);
	const start = pi.events.length;
	await pi.request({ type: "prompt", message: `I want you to use a subagent for this: have it run the bash command \`sleep ${seconds}\` in the foreground (not in the background) and report when it ends.` });
	const sleeping = () => execSync("ps -eo args=").toString().split("\n").some((line) => line.trim() === `sleep ${seconds}`);
	const deadline = Date.now() + TURN_MS;
	while (!sleeping()) {
		assert.ok(Date.now() < deadline, "the child never started the sleep");
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	await pi.request({ type: "abort" }, 60_000);
	const ended = Date.now() + 30_000;
	while (!pi.events.slice(start).some((event) => event.type === "agent_end")) {
		assert.ok(Date.now() < ended, "the run did not end after the abort");
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	const run = pi.events.slice(start);
	const agentCall = toolCalls(run).find((call) => call.name === "agent");
	assert.ok(agentCall?.isError, "the agent call ended as an error");
	assert.match(textOf(agentCall.result), /Subagent stopped/);
	await new Promise((resolve) => setTimeout(resolve, 2000));
	assert.equal(sleeping(), false, "the child's command was killed");
});
