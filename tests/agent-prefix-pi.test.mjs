// A subagent on its parent's model sends the parent's prefix (system message, tool list and, for a
// fork, the history), so the provider's prompt cache covers it. Through Pi itself, driven by a
// scripted model (tests/helpers/fake-model.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { dateText } from "../extensions/context.ts";
import { fakeModel, lastToolResult } from "./helpers/fake-model.mjs";
import { makeAgentDir, REPO_DIR, startMypi } from "./helpers/probe.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

const until = async (check, what, ms = 30_000) => {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(check(), what);
};
const text = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join(""));
const names = (request) => request.tools.map((tool) => tool.function?.name ?? tool.name);
const said = (requests, line) => requests.some((request) => JSON.stringify(request.messages).includes(line));
const FRESH_LEAD =
	"[Harness note. The system prompt above is shared with the agent that started you and was written for that agent. You are its subagent, so where this note and the system prompt differ, follow this note. You are a subagent: ";
const FORK_LEAD =
	"[Harness note. The conversation above belongs to another agent and is kept only for context; the system prompt was written for that agent too. You are its subagent, so where this note and the system prompt differ, follow this note. Any request above to use subagents was already met by starting you. You are a subagent: ";
const NOTE_END = "End with a self-contained report: what you did, what you found, which files you changed, and anything left undone or uncertain.";
const SUMMARY = (request) => request.messages.some((message) => text(message).includes("context summarization"));

/**
 * A parent and its children, each following its own script. A request is a child's when one of its
 * user messages contains that child's marker (its task); a summary request answers "SUMMARY" and the
 * markers it saw.
 */
async function scripted(parent, children, { settings, models } = {}) {
	const seen = { parent: [], summary: [] };
	for (const marker of Object.keys(children)) seen[marker] = [];
	const route = (request) => {
		if (SUMMARY(request)) {
			seen.summary.push(request);
			// Naming the child it summarizes, so that child's later requests are still told apart.
			return { text: ["SUMMARY", ...Object.keys(children).filter((marker) => JSON.stringify(request.messages).includes(marker))].join(" ") };
		}
		const who = Object.keys(children).find((marker) => request.messages.some((message) => message.role === "user" && text(message).includes(marker))) ?? "parent";
		seen[who].push(request);
		return (who === "parent" ? parent : children[who])[seen[who].length - 1]?.() ?? { text: "ok" };
	};
	const model = await fakeModel(Array.from({ length: 40 }, () => route));
	const agent = makeAgentDir();
	model.install(agent);
	cleanups.push(model.close, () => agent.cleanup());
	if (models) {
		const path = join(agent.agentDir, "models.json");
		const json = JSON.parse(readFileSync(path, "utf8"));
		models(json);
		writeFileSync(path, JSON.stringify(json));
	}
	if (settings) {
		const path = join(agent.agentDir, "settings.json");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...settings }));
	}
	return { agent, seen };
}

/** The parent's request that called the tool with `marker` in its arguments: the one before the call's result. */
const issuing = (requests, marker) => {
	const at = requests.findIndex((request) => request.messages.some((message) => JSON.stringify(message.tool_calls ?? []).includes(marker)));
	assert.ok(at > 0, `no parent request carries the call with ${marker}`);
	return requests[at - 1];
};

function samePrefix(child, parent, what) {
	assert.equal(child.messages[0].role, "system", `${what}: no system head`);
	assert.equal(JSON.stringify(child.messages[0]), JSON.stringify(parent.messages[0]), `${what}: the system message differs`);
	assert.equal(JSON.stringify(child.tools), JSON.stringify(parent.tools), `${what}: the tools differ: ${names(child)} vs ${names(parent)}`);
}

test("a fork's first request starts with its parent's last request: system message, tools and history", async () => {
	const { agent, seen } = await scripted(
		[
			() => ({ tool: "bash", args: { command: "echo hi" } }),
			() => ({ tool: "agent", args: { description: "forked", prompt: "CHILD-FORK: do it.", fork: true } }),
			() => ({ text: "started" }),
		],
		{ "CHILD-FORK": [() => ({ text: "done it" })] },
	);
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (forked) finished"), "the fork reported");
	const parent = issuing(seen.parent, "CHILD-FORK");
	const [child] = seen["CHILD-FORK"];
	samePrefix(child, parent, "fork");
	assert.equal(JSON.stringify(child.messages.slice(0, parent.messages.length)), JSON.stringify(parent.messages), "the history differs");
	const first = text(child.messages[parent.messages.length]);
	assert.ok(first.startsWith(FORK_LEAD), first);
	assert.ok(
		first.endsWith(
			`${NOTE_END} Do only the task below, yourself. The tools agent, agent_send, goal_create and goal_update are listed but not available to you: any call to them fails.]\n\nCHILD-FORK: do it.`,
		),
		first,
	);
	// The fork sentence of the note is in its system prompt only, for after a compaction.
	assert.ok(!first.includes("The conversation before your task is the other agent's"), first);
	assert.ok(!first.includes("[The conversation above is another agent's"), first);
});

/** A repository with one commit. */
function repo(agent) {
	const dir = join(agent.root, "repo");
	mkdirSync(dir);
	const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q");
	writeFileSync(join(dir, "file.txt"), "one\n");
	git("add", ".");
	git("commit", "-qm", "first");
	return dir;
}

test("fresh and read-only children send their parent's system message and tools; worktree children their own", async () => {
	const { agent, seen } = await scripted(
		[
			() => ({ tool: "agent", args: { description: "fresh", prompt: "CHILD-FRESH: look." } }),
			() => ({ tool: "agent", args: { description: "reader", prompt: "CHILD-RO: look.", read_only: true } }),
			() => ({ tool: "agent", args: { description: "tree", prompt: "CHILD-WT: look.", isolation: "worktree" } }),
			() => ({ text: "started" }),
		],
		{ "CHILD-FRESH": [() => ({ text: "looked" })], "CHILD-RO": [() => ({ text: "looked" })], "CHILD-WT": [() => ({ text: "looked" })] },
	);
	const pi = startMypi({ agent, cwd: repo(agent) });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => ["fresh", "reader", "tree"].every((label) => said(seen.parent, `(${label}) finished`)), "the children reported");
	for (const [marker, tools] of [
		["CHILD-FRESH", "agent, agent_send, goal_create and goal_update"],
		["CHILD-RO", "edit, write, agent, agent_send, goal_create and goal_update"],
	]) {
		const [child] = seen[marker];
		samePrefix(child, issuing(seen.parent, marker), marker);
		assert.equal(child.messages.length, 2, `${marker}: ${child.messages.map((message) => message.role)}`);
		const first = text(child.messages[1]);
		assert.ok(first.startsWith(FRESH_LEAD), first);
		assert.ok(
			first.endsWith(`${NOTE_END} The tools ${tools} are listed but not available to you: any call to them fails, so do the work yourself.]\n\n${marker}: look.`),
			first,
		);
	}
	assert.match(text(seen["CHILD-RO"][0].messages[1]), /You are read-only: you have no edit or write tool\./);
	// The parent's prompt names the parent's directory: a worktree child keeps its own.
	const [tree] = seen["CHILD-WT"];
	assert.match(text(tree.messages[0]), /You work in the git worktree /);
	assert.ok(!names(tree).includes("agent"), names(tree).join(","));
	assert.equal(text(tree.messages[1]), "CHILD-WT: look.");
});

test("a child on another model sends its own system prompt and tools", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "other", prompt: "CHILD-OTHER: look.", model: "fake/other" } }), () => ({ text: "started" })],
		{ "CHILD-OTHER": [() => ({ text: "looked" })] },
		{
			settings: { subagents: { models: ["fake/other"] } },
			models: (json) => json.providers.fake.models.push({ id: "other", contextWindow: 100000, maxTokens: 1000 }),
		},
	);
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (other) finished"), "the child reported");
	const [child] = seen["CHILD-OTHER"];
	assert.equal(child.model, "other");
	assert.match(text(child.messages[0]), /You are a subagent/);
	assert.ok(!names(child).includes("agent"), names(child).join(","));
	assert.equal(text(child.messages[1]), "CHILD-OTHER: look.");
});

test("a child's call to a declared tool it lacks fails, and the child carries on", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "nested", prompt: "CHILD-NEST: look." } }), () => ({ text: "started" })],
		{ "CHILD-NEST": [() => ({ tool: "agent", args: { description: "deeper", prompt: "x" } }), () => ({ text: "carried on" })] },
	);
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (nested) finished"), "the child reported");
	assert.equal(seen["CHILD-NEST"].length, 2);
	assert.ok(names(seen["CHILD-NEST"][0]).includes("agent"), "the child does not declare agent");
	assert.equal(lastToolResult(seen["CHILD-NEST"][1]), "Tool agent not found");
	assert.ok(said(seen.parent, "carried on"), "the report");
});

test("a continued child, reopened from its session, sends the same prefix", async () => {
	const { agent, seen } = await scripted(
		[
			() => ({ tool: "agent", args: { description: "again", prompt: "CHILD-AGAIN: look." } }),
			() => ({ text: "started" }),
			// The report's run.
			() => ({ text: "noted" }),
			() => ({ tool: "agent_send", args: { id: "a1", message: "Once more." } }),
			() => ({ text: "sent" }),
		],
		{ "CHILD-AGAIN": [() => ({ text: "looked" }), () => ({ text: "looked again" })] },
	);
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (again) finished"), "the first run reported");
	await pi.prompt("continue it", 60_000);
	await until(() => seen["CHILD-AGAIN"].length >= 2, "the continued child ran");
	const [first, second] = seen["CHILD-AGAIN"];
	samePrefix(second, first, "continued");
	samePrefix(first, issuing(seen.parent, "CHILD-AGAIN"), "first");
	assert.equal(JSON.stringify(second.messages.slice(0, first.messages.length)), JSON.stringify(first.messages), "the history differs");
});

test("a fork whose seed is over the compaction threshold compacts and sends its own head", async () => {
	const { agent, seen } = await scripted(
		[
			() => ({ tool: "bash", args: { command: "seq 100000 106000" } }),
			() => ({ tool: "agent", args: { description: "big", prompt: "CHILD-BIG: do it.", fork: true } }),
			() => ({ text: "started" }),
		],
		{ "CHILD-BIG": [() => ({ text: "done it" })] },
		{
			// A window the command's output fills (Pi estimates from text: no usage from this model).
			settings: { compaction: { reserveTokens: 4000, keepRecentTokens: 1 } },
			models: (json) => (json.providers.fake.models[0].contextWindow = 10000),
		},
	);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "parent-no-compact.ts")] });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (big) finished"), "the fork reported");
	const [child] = seen["CHILD-BIG"];
	assert.ok(seen.summary.length && text(child.messages[1]).includes("compacted"), "the fork compacted before its first request");
	assert.equal(child.messages[0].role, "system");
	assert.match(text(child.messages[0]), /You are a subagent/);
	assert.ok(!names(child).includes("agent"), names(child).join(","));
});

test("a fresh child's prefix is the parent's after a tool change in the parent's transcript", async () => {
	const { agent, seen } = await scripted(
		[() => ({ text: "hello" }), () => ({ tool: "agent", args: { description: "later", prompt: "CHILD-LATER: look." } }), () => ({ text: "started" })],
		{ "CHILD-LATER": [() => ({ text: "looked" })] },
	);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "tool-switch.ts")] });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	// A command runs no agent turn; the next request carries a later system message removing the tool.
	await pi.request({ type: "prompt", message: "/drop-tool web_fetch" });
	await pi.prompt("now start it", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (later) finished"), "the child reported");
	const parent = issuing(seen.parent, "CHILD-LATER");
	assert.ok(names(seen.parent[0]).includes("web_fetch") && !names(parent).includes("web_fetch"), "the parent's tools did not change");
	samePrefix(seen["CHILD-LATER"][0], parent, "after a tool change");
});

test("with codemode's only mode set, a child sends its own prefix", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "coded", prompt: "CHILD-CODE: look." } }), () => ({ text: "started" })],
		{ "CHILD-CODE": [() => ({ text: "looked" })] },
		{ settings: { codemode: { mode: "only" } } },
	);
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (coded) finished"), "the child reported");
	const [child] = seen["CHILD-CODE"];
	assert.match(text(child.messages[0]), /You are a subagent/);
	assert.equal(text(child.messages[1]), "CHILD-CODE: look.");
});

test("a fork after its parent compacted starts with the parent's last request, summary included", async () => {
	const { agent, seen } = await scripted(
		[
			() => ({ tool: "bash", args: { command: "echo hi" } }),
			() => ({ text: "said hi" }),
			// After the compaction.
			() => ({ tool: "agent", args: { description: "after", prompt: "CHILD-AFTER: do it.", fork: true } }),
			() => ({ text: "started" }),
		],
		{ "CHILD-AFTER": [() => ({ text: "done it" })] },
		// Keep almost nothing, so the compaction has something to summarize.
		{ settings: { compaction: { keepRecentTokens: 1 } } },
	);
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await pi.request({ type: "compact" }, 60_000);
	await pi.prompt("now fork", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (after) finished"), "the fork reported");
	const parent = issuing(seen.parent, "CHILD-AFTER");
	assert.ok(text(parent.messages[1]).includes("<summary>"), "the parent compacted before the call");
	const [child] = seen["CHILD-AFTER"];
	samePrefix(child, parent, "fork after compaction");
	assert.equal(JSON.stringify(child.messages.slice(0, parent.messages.length)), JSON.stringify(parent.messages), "the history differs");
});

test("a fresh child shares a parent prompt whose sections came in another order than Pi builds them", async () => {
	const { agent, seen } = await scripted(
		[() => ({ text: "hello" }), () => ({ tool: "agent", args: { description: "order", prompt: "CHILD-ORDER: look." } }), () => ({ text: "started" })],
		{ "CHILD-ORDER": [() => ({ text: "looked" })] },
	);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "late-section.ts")] });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await pi.prompt("now start it", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (order) finished"), "the child reported");
	const parent = issuing(seen.parent, "CHILD-ORDER");
	assert.ok(text(parent.messages[0]).endsWith("<addendum>\nLATE ADDENDUM\n</addendum>"), "the addendum is not last in the parent's prompt");
	samePrefix(seen["CHILD-ORDER"][0], parent, "reordered sections");
});

for (const fork of [false, true]) {
	test(`a ${fork ? "fork" : "fresh child"} of a parent started on another day shares its prefix and is told today's date once`, async () => {
		const { agent, seen } = await scripted(
			[
				() => ({ tool: "bash", args: { command: "echo hi" } }),
				() => ({ tool: "agent", args: { description: "dated", prompt: "CHILD-DATED: look.", fork } }),
				() => ({ text: "started" }),
			],
			{ "CHILD-DATED": [() => ({ text: "looked" })] },
		);
		const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "stale-date.ts")] });
		cleanups.push(() => pi.close());
		await pi.request({ type: "get_state" }, 60_000);
		await pi.prompt("go", 60_000);
		await until(() => said(seen.parent, "Subagent a1 (dated) finished"), "the child reported");
		const parent = issuing(seen.parent, "CHILD-DATED");
		assert.match(text(parent.messages[0]), /2001-01-01/);
		const [child] = seen["CHILD-DATED"];
		samePrefix(child, parent, "another day");
		// A fork has the parent's own new-day message; a fresh child gets one of its own.
		const today = child.messages.filter((message) => text(message) === dateText());
		assert.equal(today.length, 1, JSON.stringify(child.messages.map((message) => text(message).slice(0, 60))));
	});
}

test("a direct MCP tool of the parent is named unavailable to the child, and fails there", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "mcp", prompt: "CHILD-MCP: ping." } }), () => ({ text: "started" })],
		{ "CHILD-MCP": [() => ({ tool: "mcp__fake__ping", args: {} }), () => ({ text: "pinged" })] },
	);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "tool-switch.ts")] });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (mcp) finished"), "the child reported");
	const [first, second] = seen["CHILD-MCP"];
	assert.ok(names(first).includes("mcp__fake__ping"), "the parent's MCP tool is not declared");
	assert.match(text(first.messages[1]), /The tools [^\]]*mcp__fake__ping[^\]]* are listed but not available to you/);
	assert.equal(lastToolResult(second), "Tool mcp__fake__ping not found");
});

test("with a custom system prompt, a child's own prompt holds its note after the child compacts", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "custom", prompt: "CHILD-CUSTOM: count.", read_only: true } }), () => ({ text: "started" })],
		{ "CHILD-CUSTOM": [() => ({ tool: "bash", args: { command: "seq 100000 106000" } }), () => ({ text: "counted" })] },
		{
			// A window the command's output fills (Pi estimates from text: no usage from this model).
			settings: { compaction: { reserveTokens: 4000, keepRecentTokens: 1 } },
			models: (json) => (json.providers.fake.models[0].contextWindow = 10000),
		},
	);
	const pi = startMypi({ agent, extraArgs: ["--system-prompt", "CUSTOM-PROMPT: you help."] });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (custom) finished"), "the child reported");
	const after = seen["CHILD-CUSTOM"].at(-1);
	assert.ok(seen.summary.length && !said([after], "CHILD-CUSTOM: count."), "the child compacted its first message away");
	const system = text(after.messages[0]);
	assert.match(system, /^CUSTOM-PROMPT: you help\./);
	assert.match(system, /You are a subagent: another agent, not the user/);
	assert.match(system, /You are read-only: you have no edit or write tool\./);
});

test("a child an extension moves to another model sends its own prompt", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "moved", prompt: "CHILD-MOVED: look." } }), () => ({ text: "started" })],
		{ "CHILD-MOVED": [() => ({ text: "looked" })] },
		{ models: (json) => json.providers.fake.models.push({ id: "other", contextWindow: 100000, maxTokens: 1000 }) },
	);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "child-model.ts")] });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (moved) finished"), "the child reported");
	const [child] = seen["CHILD-MOVED"];
	assert.equal(child.model, "other");
	assert.match(text(child.messages[0]), /You are powered by the model other/);
	assert.ok(!names(child).includes("agent"), names(child).join(","));
});

for (const [kind, fork, args] of [
	["fork", true, []],
	["fresh child without a session file", false, ["--no-session"]],
]) {
	test(`a ${kind} stopped while starting and then continued gets its task and sends its own prompt`, async () => {
		const { agent, seen } = await scripted(
			[
				() => ({ tool: "agent", args: { description: "stopped", prompt: "CHILD-STOP: do it.", fork } }),
				// Until the child's session start is held, after its session and prefix entry were made.
				() => ({ tool: "bash", args: { command: `until [ -e "$MYPI_SLOW_MARK" ]; do sleep 0.1; done` } }),
				() => ({ tool: "task_stop", args: { id: "a1" } }),
				() => ({ text: "stopped it" }),
				() => ({ tool: "agent_send", args: { id: "a1", message: "CHILD-STOP: carry on." } }),
				() => ({ text: "sent" }),
			],
			{ "CHILD-STOP": [() => ({ text: "carried on" })] },
		);
		const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "slow-open.ts"), ...args], env: { MYPI_SLOW_MARK: join(agent.root, "held") } });
		cleanups.push(() => pi.close());
		await pi.request({ type: "get_state" }, 60_000);
		await pi.prompt("go", 60_000);
		// Past the hold.
		await new Promise((resolve) => setTimeout(resolve, 3_500));
		assert.equal(seen["CHILD-STOP"].length, 0, "the stopped child sent a request");
		await pi.prompt("continue it", 60_000);
		await until(() => seen["CHILD-STOP"].length >= 1, "the continued child ran");
		const [child] = seen["CHILD-STOP"];
		// Its first message never went out: it gets its task now, and its own prompt holds the note.
		assert.ok(said([child], "CHILD-STOP: do it."), "the task never went out");
		assert.match(text(child.messages[0]), /You are a subagent: another agent, not the user/);
		assert.ok(!names(child).includes("agent"), names(child).join(","));
	});
}

test("a child whose system messages a context handler folds together keeps its own later tool change", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "folded", prompt: "CHILD-FOLD: look." } }), () => ({ text: "started" })],
		{ "CHILD-FOLD": [() => ({ tool: "bash", args: { command: "echo hi" } }), () => ({ text: "looked" })] },
	);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "child-context.ts")], env: { MYPI_CHILD_CONTEXT: "collapse" } });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (folded) finished"), "the child reported");
	const [first, second] = seen["CHILD-FOLD"];
	// Pinned and swapped at the first request; folded only from the second on.
	samePrefix(first, issuing(seen.parent, "CHILD-FOLD"), "first request");
	assert.ok(!names(second).includes("read"), `the child's tool change is undone: ${names(second)}`);
});

test("a child whose own handler changes its declarations is not given the parent's back", async () => {
	const { agent, seen } = await scripted(
		[() => ({ tool: "agent", args: { description: "filtered", prompt: "CHILD-FILTER: look." } }), () => ({ text: "started" })],
		{ "CHILD-FILTER": [() => ({ text: "looked" })] },
	);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "child-context.ts")], env: { MYPI_CHILD_CONTEXT: "filter" } });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (filtered) finished"), "the child reported");
	const [child] = seen["CHILD-FILTER"];
	assert.ok(names(seen.parent[0]).includes("web_fetch"));
	assert.ok(!names(child).includes("web_fetch"), `the child's filter is undone: ${names(child)}`);
});

/** A parent starting one fresh child whose requests the child-context fixture shapes by `mode`. */
async function shaped(mode, marker, child, { parent, files } = {}) {
	const { agent, seen } = await scripted(
		parent ?? [() => ({ tool: "agent", args: { description: "shaped", prompt: `${marker}: look.` } }), () => ({ text: "started" })],
		{ [marker]: child },
	);
	for (const [name, content] of Object.entries(files ?? {})) writeFileSync(join(agent.root, name), content);
	const pi = startMypi({ agent, extraArgs: ["-e", join(REPO_DIR, "tests", "fixtures", "child-context.ts")], env: { MYPI_CHILD_CONTEXT: mode } });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (shaped) finished"), "the child reported");
	return { pi, seen };
}

test("a child whose note a context edit removed after the pin sends its own prompt", async () => {
	const { seen } = await shaped("edit", "CHILD-EDIT", [() => ({ tool: "bash", args: { command: "echo hi" } }), () => ({ text: "looked" })]);
	const [first, second] = seen["CHILD-EDIT"];
	samePrefix(first, issuing(seen.parent, "CHILD-EDIT"), "before the edit");
	assert.ok(!said([second], "[Harness note."), "the edit kept the note");
	assert.match(text(second.messages[0]), /You are a subagent: another agent, not the user/);
});

test("a child with a prefix entry from mypi v0.5.0 sends its own prompt", async () => {
	const { pi, seen } = await shaped("old-entry", "CHILD-OLD", [() => ({ text: "looked" }), () => ({ text: "looked again" })], {
		parent: [
			() => ({ tool: "agent", args: { description: "shaped", prompt: "CHILD-OLD: look." } }),
			() => ({ text: "started" }),
			// The report's run.
			() => ({ text: "noted" }),
			() => ({ tool: "agent_send", args: { id: "a1", message: "Once more." } }),
			() => ({ text: "sent" }),
		],
	});
	await pi.prompt("continue it", 60_000);
	await until(() => seen["CHILD-OLD"].length >= 2, "the continued child ran");
	const [first, second] = seen["CHILD-OLD"];
	samePrefix(first, issuing(seen.parent, "CHILD-OLD"), "before");
	assert.match(text(second.messages[0]), /You are a subagent: another agent, not the user/);
});

test("a child whose AGENTS.md changed after its parent loaded it sends its own prompt", async () => {
	const { seen } = await shaped("none", "CHILD-AGENTS", [() => ({ text: "looked" })], {
		files: { "AGENTS.md": "Old rule: RULE-ONE.\n" },
		parent: [
			() => ({ tool: "bash", args: { command: "echo 'New rule: RULE-TWO.' > AGENTS.md" } }),
			() => ({ tool: "agent", args: { description: "shaped", prompt: "CHILD-AGENTS: look." } }),
			() => ({ text: "started" }),
		],
	});
	const [child] = seen["CHILD-AGENTS"];
	assert.match(text(issuing(seen.parent, "CHILD-AGENTS").messages[0]), /RULE-ONE/);
	assert.match(text(child.messages[0]), /RULE-TWO/);
	assert.doesNotMatch(text(child.messages[0]), /RULE-ONE/);
});

test("a child whose day is not its parent's sends its own prompt", async () => {
	const { seen } = await shaped("date", "CHILD-DAY", [() => ({ text: "looked" })]);
	const [child] = seen["CHILD-DAY"];
	assert.match(text(child.messages[0]), /2001-01-01/);
	assert.match(text(child.messages[0]), /You are a subagent: another agent, not the user/);
});

test("a child whose tools an extension narrowed as its run started does not declare them", async () => {
	const { seen } = await shaped("narrow", "CHILD-NARROW", [() => ({ text: "looked" })]);
	const [child] = seen["CHILD-NARROW"];
	assert.ok(names(seen.parent[0]).includes("web_fetch"));
	assert.ok(!names(child).includes("web_fetch"), `the narrowed tool is declared: ${names(child)}`);
});
