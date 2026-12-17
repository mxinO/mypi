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

// In-process cases, on a stub Pi (tests/helpers/fake-pi.mjs): the moments a real Pi cannot be held in.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakePi } from "./helpers/fake-pi.mjs";

const stubAgentDir = mkdtempSync(join(tmpdir(), "mypi-tasks-stub-"));
process.env.PI_CODING_AGENT_DIR ??= stubAgentDir;
cleanups.push(() => rmSync(stubAgentDir, { recursive: true, force: true }));
// Imported once the helper resolves Pi's packages.
const { default: tasks } = await import("../extensions/tasks.ts");

/** tasks.ts on a stub Pi, shut down and its output folder removed when test `t` ends. */
async function tasksStub(t) {
	const stub = fakePi({ entries: [{ type: "message", message: { role: "user" } }] });
	tasks(stub.pi);
	await stub.emit("session_start", { reason: "startup" });
	t.after(async () => {
		await stub.emit("session_shutdown");
		stub.cleanup();
	});
	// Starts a background command; returns its id, read from the result.
	const background = async (command) => {
		const result = await stub.tools.get("bash").execute("call", { command, run_in_background: true }, new AbortController().signal, () => {}, stub.ctx);
		return /\bb\d+\b/.exec(result.content.map((part) => part.text).join(""))[0];
	};
	const notes = () => stub.sent.filter((each) => each.message.customType === KIND);
	return { ...stub, background, notes };
}
const until = async (done, ms = 5000) => {
	for (const end = Date.now() + ms; !done(); ) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

// Pi's isIdle() is false during a compaction and a /tree summary; each is outside a run here.
for (const [what, end] of [
	["a manual compaction", "session_compact_failed"],
	["a /tree summary", "session_tree"],
	["a /tree summary that is cancelled (no event)", undefined],
]) {
	test(`a task's end during ${what} waits for it, then starts its run`, async (t) => {
		const stub = await tasksStub(t);
		await stub.background("sleep 0.2");
		stub.state.idle = false;
		await until(() => stub.entries.some((entry) => entry.customType === "mypi-shell" && entry.data.status === "done"));
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(stub.notes(), [], "nothing that would start a run beside it");
		stub.state.idle = true;
		if (end) await stub.emit(end);
		else await until(() => stub.notes().length > 0, 3000);
		assert.deepEqual(
			stub.notes().map((each) => each.options),
			[{ deliverAs: "followUp", triggerTurn: true }],
		);
	});
}

test("an end /tasks stop all holds for the next message is saved until seen, so a quit keeps it", async (t) => {
	const stub = await tasksStub(t);
	const id = await stub.background("sleep 30");
	await stub.command("tasks", "stop all");
	const [note] = stub.notes();
	assert.equal(note.options.deliverAs, "nextTurn");
	const latest = () => stub.entries.filter((entry) => entry.customType === "mypi-shell" && entry.data.id === id).at(-1).data;
	assert.equal(latest().undelivered, note.message.content, "saved, for a restart's report");
	await stub.emit("message_end", { message: { role: "custom", customType: KIND, details: note.message.details } });
	assert.equal(latest().undelivered, undefined, "cleared once it is in the transcript");
});
