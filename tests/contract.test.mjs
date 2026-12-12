// What a Pi session with mypi exposes. An upstream release that adds or renames a tool or command
// fails here until we decide to keep it, configure it away, or drop it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { RULE } from "../extensions/command-guard.ts";
import { makeAgentDir, probe, systemPrompt } from "./helpers/probe.mjs";

const ACTIVE_TOOLS = [
	"bash", "edit", "read", "write",
	// pi-web-access (source_check off in its config)
	"fetch_content", "get_search_content", "web_search",
	// pi-subagents (supervisor tools and bg_wait hidden by extensions/tool-filter.ts)
	"subagent",
	// extensions/todo.ts
	"todo_write",
	// pi-background-tasks (PI_BG_FEATURES=process)
	"bg_kill", "bg_logs", "bg_run", "bg_status",
];
const INACTIVE_TOOLS = ["bg_wait", "contact_supervisor", "find", "grep", "ls", "powershell", "subagent_launch", "subagent_supervisor", "web_enable"];
const COMMANDS = [
	"bg", "bg-clear", "bg-tasks", "bg-update", "jobs", "kill", "logs", "tasks", // pi-background-tasks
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
test("todo_write adds nothing to the system prompt (its guidance is in the tool definition)", () => {
	assert.doesNotMatch(prompt, /todo_write/);
});
test("hidden tools are not in the system prompt", () => {
	for (const name of ["bg_wait", "contact_supervisor", "subagent_supervisor"]) assert.doesNotMatch(prompt, new RegExp(`^- ${name}:`, "m"));
});
test("the destructive-command rule is in the system prompt", () => {
	assert.ok(prompt.includes(`- ${RULE}`), "extensions/command-guard.ts adds its rule to <rules>");
});
