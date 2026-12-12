// What a Pi session with mypi exposes. An upstream release that adds or renames a tool or command
// fails here until we decide to keep it, configure it away, or drop it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { makeAgentDir, probe } from "./helpers/probe.mjs";

const ACTIVE_TOOLS = [
	"bash", "edit", "read", "write",
	// pi-web-access (source_check off in its config)
	"fetch_content", "get_search_content", "web_search",
	// pi-subagents (supervisor tools and bg_wait hidden by extensions/tool-filter.ts)
	"subagent",
	// @juicesharp/rpiv-todo
	"todo",
	// pi-background-tasks (PI_BG_FEATURES=process)
	"bg_kill", "bg_logs", "bg_run", "bg_status",
];
const INACTIVE_TOOLS = ["bg_wait", "contact_supervisor", "find", "grep", "ls", "powershell", "subagent_launch", "subagent_supervisor", "web_enable"];
const COMMANDS = [
	"bg", "bg-clear", "bg-tasks", "bg-update", "jobs", "kill", "logs", "tasks", // pi-background-tasks
	"todos", // rpiv-todo
];

let agent, loaded;
before(async () => {
	agent = makeAgentDir();
	loaded = await probe(agent);
});
after(() => agent?.cleanup());

test("active tools", () => assert.deepEqual(loaded.active, [...ACTIVE_TOOLS].sort()));
test("registered but inactive tools", () => {
	assert.deepEqual(loaded.tools.filter((name) => !loaded.active.includes(name)), [...INACTIVE_TOOLS].sort());
});
test("commands", () => assert.deepEqual(loaded.commands, [...COMMANDS].sort()));
