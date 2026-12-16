// Task notifications through Pi itself, driven by a scripted model over RPC.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { KIND } from "../extensions/agent-helpers.ts";
import { fakeModel } from "./helpers/fake-model.mjs";
import { makeAgentDir, startMypi } from "./helpers/probe.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

const text = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");

// A task's end is for the model, like a tool result: Claude Code and Codex never show a subagent's
// report or a background command's end as a message in the conversation. Shown, it read as the
// user's own message in hosts that render custom messages, and repeated the whole report.
test("a task's end reaches the model and starts its run, but is not shown in the conversation", async () => {
	const model = await fakeModel([
		() => ({ tool: "bash", args: { command: "echo task-end-marker", run_in_background: true } }),
		() => ({ text: "started it" }),
		() => ({ text: "saw it end" }),
	]);
	const agent = makeAgentDir();
	model.install(agent);
	cleanups.push(model.close, () => agent.cleanup());
	const pi = startMypi({ agent });
	cleanups.push(() => pi.close());
	await pi.request({ type: "get_state" }, 60_000);

	await pi.prompt("run it in the background", 60_000);
	const deadline = Date.now() + 30_000;
	while (model.requests.length < 3) {
		if (Date.now() > deadline) throw new Error(`the end never started a run; stderr: ${pi.stderr().slice(-2000)}`);
		await new Promise((done) => setTimeout(done, 50));
	}

	// The model is given the end...
	assert.ok(model.requests[2].messages.some((message) => message.role === "user" && text(message.content).includes("task-end-marker")),
		JSON.stringify(model.requests[2].messages.map((message) => [message.role, text(message.content).slice(0, 80)])));
	// ...and it is recorded, hidden, in the session.
	const sessions = join(agent.root, "sessions");
	const entries = readdirSync(sessions, { recursive: true }).filter((name) => String(name).endsWith(".jsonl"))
		.flatMap((name) => readFileSync(join(sessions, String(name)), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
	const notes = entries.filter((entry) => entry.type === "custom_message" && entry.customType === KIND);
	assert.ok(notes.length > 0, "the notification is in the session");
	assert.deepEqual(notes.map((entry) => entry.display), notes.map(() => false));
});
