// What a Pi session with mypi exposes. An upstream release that adds or renames a tool or command
// fails here until we decide to keep it, configure it away, or drop it.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { GIT_RULE, RULE } from "../extensions/command-guard.ts";
import { dateText } from "../extensions/context.ts";
import { BASH_NOTE } from "../extensions/shell-core.ts";
import { makeAgentDir, probe, systemPrompt } from "./helpers/probe.mjs";

const ACTIVE_TOOLS = [
	"bash", "edit", "read", "write",
	// extensions/web.ts
	"web_fetch", "web_search",
	// extensions/tasks.ts (subagents and background commands; `bash` is overridden, see below)
	"agent", "agent_send", "task_list", "task_send", "task_stop",
	// extensions/todo.ts
	"todo_write",
	// extensions/goal.ts: on even without a goal, so the tool list never changes (prompt cache)
	"goal_create",
	"goal_update",
];
const INACTIVE_TOOLS = [
	"find", "grep", "ls", "powershell",
];
const COMMANDS = [
	"tasks", // extensions/tasks.ts
	"goal", // extensions/goal.ts
];

let agent, loaded, prompt;
before(async () => {
	agent = makeAgentDir();
	loaded = await probe(agent);
	prompt = await systemPrompt(agent);
});
after(() => agent?.cleanup());

test("active tools", () => assert.deepEqual(loaded.active, [...ACTIVE_TOOLS].sort()));
test("registered but inactive tools", () => {
	assert.deepEqual(loaded.tools.filter((name) => !loaded.active.includes(name)), [...INACTIVE_TOOLS].sort());
});
test("commands", () => assert.deepEqual(loaded.commands, [...COMMANDS].sort()));
test("bash is Pi's own plus run_in_background and tty", () => {
	assert.deepEqual(Object.keys(loaded.bash.parameters.properties), ["command", "timeout", "run_in_background", "tty"]);
	assert.deepEqual(loaded.bash.parameters.required, ["command"]);
	assert.ok(loaded.bash.description.startsWith("Execute a bash command"), "Pi's description first");
	assert.ok(loaded.bash.description.endsWith(BASH_NOTE));
});
test("todo_write adds nothing to the system prompt (its guidance is in the tool definition)", () => {
	assert.doesNotMatch(prompt, /todo_write/);
});
test("the destructive-command rule is in the system prompt", () => {
	assert.ok(prompt.includes(`- ${RULE}`), "extensions/command-guard.ts adds its rule to <rules>");
});
test("the git rule is in the system prompt", () => {
	assert.ok(prompt.includes(`- ${GIT_RULE}`), "extensions/command-guard.ts adds its git rule to <rules>");
});
test("today's date is a section of the system prompt", () => {
	assert.ok(prompt.includes(`<date>\n${dateText()}\n</date>`), "extensions/context.ts adds the date");
});
test("agent offers no model choice unless settings list the subagent models", () => {
	assert.equal(loaded.agent.properties.model, undefined);
	assert.ok(loaded.agent.properties.thinking, "thinking is still offered");
});
test("agent's model is an enum of the configured subagent models, notes included", async () => {
	const own = makeAgentDir();
	try {
		const path = join(own.agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(path, "utf8"));
		settings.subagents = { models: ["p/fast", { id: "p/strong", note: "careful reviews" }, { note: "no id" }, "p/fast"] };
		writeFileSync(path, JSON.stringify(settings));
		const { agent: params, active } = await probe(own);
		assert.ok(active.includes("agent"), "agent stays active after re-registration");
		assert.deepEqual(params.properties.model.enum, ["p/fast", "p/strong"]);
		assert.match(params.properties.model.description, /Set it only when the user, AGENTS\.md or a skill asks for another model: .* Choices: p\/fast; p\/strong \(careful reviews\)\.$/);
	} finally {
		own.cleanup();
	}
});
