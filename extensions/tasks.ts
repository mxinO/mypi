// mypi's background tasks: subagents (agent.ts) and background shell commands (shell.ts), shaped like
// Claude Code's. Both report through one confirmed-delivery path, and share `task_stop`, `task_list`
// and `/tasks`.
//
// Delivery: a task's end is a custom message that starts the parent's next turn (or joins the current
// one). It stays pending until the message is in the transcript, and is re-sent when Esc, RPC's
// clear_queue or the end of a run dropped it. Print and JSON mode end when a run settles, so there the
// run waits for running tasks and takes their messages instead.
//
// Subagents load this extension too (they are sessions in the same harness), marked by CHILD_FLAG:
// its run ends at its final answer, so like a print run it waits there for its own background commands
// and takes their ends as messages; those still running when it ends are stopped.
//
// The model-facing text was reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with
// the same care.
import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ChildRecord, Note } from "./agent-core.ts";
import { appended, childWaits, dedupe, KIND, name, notes } from "./agent-helpers.ts";
import { CHILD_FLAG, captureSystem, type Hub, registerSubagents, result } from "./agent.ts";
import { type ShellRecord, Shells, shellNotes } from "./shell-core.ts";
import { shellTool } from "./shell.ts";
import { registerCompactionNote } from "./compaction.ts";
import { registerGoal } from "./goal.ts";
import { registerSchedules } from "./schedule.ts";
import { scheduleTexts } from "./schedule-core.ts";

/** The custom entry type of background command records (notifications use KIND, like subagents'). */
const SHELL_KIND = "mypi-shell";
// Task notifications (a subagent's report, a command's end, a stall) are for the model, like a tool
// result: they reach its context and can start its run, but are not shown in the conversation --
// as Claude Code and Codex do. The model's reply is what the user reads.
const NOTE_SHOWN = false;
// A notification not seen in the transcript is re-sent after each run; past this many tries it is
// still re-sent but no longer starts a run by itself.
const MAX_WAKES = 3;

/** The kept-worktree line for a subagent whose worktree still exists, so a stop or restart names it. */
const keptLine = (record: ChildRecord | ShellRecord | undefined) => {
	const tree = record && "worktree" in record ? record.worktree : undefined;
	return tree && existsSync(tree.path) ? `[${notes.kept(tree.path, tree.branch)}]` : "";
};

export const STOP_DESCRIPTION =
	"Stop a background command or subagent and wait until it has stopped, then return its final status; or delete a schedule. Actions already taken are not undone. Stopping a command or subagent sends no message; if it ended first, its message still arrives. A stopped subagent's conversation is kept, so agent_send can continue it.";

export const LIST_DESCRIPTION =
	"List this session's background commands, subagents and schedules: id, label, status, latest activity, and output or session file (read the end of it to inspect a stuck or failed task, to confirm a server is up, or for the rest of a cut report).";

export const SEND_DESCRIPTION =
	"Type text into a command started with tty, wait for its output, and return what it printed since the last result. \\u0003 is Ctrl-C. Empty text types nothing and returns unread output, or waits for more; do not repeat it just to wait, since a message reports when the command ends. A prompt is not permission: confirm one that deletes, overwrites, publishes, pays or grants access only if the user asked for that; otherwise ask them. Never ask the user for a secret (a password, passphrase, key, token or one-time code) in chat, and never type one found in a file, the environment or output: tell the user to type it with /tasks send <id> and to reply when done, then end your turn.";

const SendParams = Type.Object({
	id: Type.String({ description: "The id of a command started with tty." }),
	text: Type.String({ description: "The text to type; end with \\n to press Enter." }),
	wait_seconds: Type.Optional(Type.Number({ description: "How long to wait for output (default 10, at most 60). The wait ends early once output stops for a second, or when the command ends." })),
});
const SEND_WAIT = 10;
const SEND_WAIT_MAX = 60;
/** While notifications are held for a compaction or tree summary, how often Pi is checked for idle. */
const HELD_CHECK_MS = 1000;

const IdParams = Type.Object({ id: Type.String({ description: "The background command's, subagent's or schedule's id." }) });

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export default function (pi: ExtensionAPI) {
	pi.registerFlag(CHILD_FLAG, { type: "boolean", default: false, description: "Internal: set by mypi in its subagents." });

	let oneShot = false;
	let onInterrupt: (() => void) | undefined;
	// Notifications not yet seen in the transcript, by key.
	const pending = new Map<string, { note: Note; tries: number; details?: object }>();
	// Print and JSON mode: notifications the settle waiter hands to the run.
	const printQueue: Note[] = [];
	let wake = () => {};
	// Stopped by `/tasks stop all`: the user stopped everything, so each end is shown with the next
	// message rather than starting a run of its own.
	const quiet = new Set<string>();
	// A run is going: from agent_start to agent_settled.
	let running = false;
	// Notifications that came during a compaction or a /tree summary outside a run, where one that starts
	// a run would start it beside them: sent when they end (or re-sent when the next run settles). A
	// cancelled or failed tree summary emits nothing, so a check also runs while any are held.
	const held = new Set<string>();
	let heldCheck: NodeJS.Timeout | undefined;
	const stopHeldCheck = () => {
		clearInterval(heldCheck);
		heldCheck = undefined;
	};

	const send = (note: Note, triggerTurn: boolean, details: object = {}) =>
		pi.sendMessage({ customType: KIND, content: note.text, display: NOTE_SHOWN, details: { key: note.key, ...details } }, { deliverAs: "followUp", triggerTurn });

	const hub: Hub = {
		owner: "",
		notify(note) {
			// An end says what else is still running, so the model knows whether to keep waiting.
			if (!note.key.includes(":stall:")) {
				const others = [agents.activeCount(), shells.activeCount()] as const;
				if (others[0] + others[1]) note = { ...note, text: `${note.text}\n\n${notes.others(...others)}` };
			}
			if (oneShot) {
				printQueue.push(note);
				wake();
				return;
			}
			// A stall note is not the end: it must not use up the stop's entry.
			const id = note.key.split(":")[0] ?? "";
			if (!note.key.includes(":stall:") && quiet.delete(id)) {
				// Saved until seen, so a quit before the next message reports it on the next start.
				(id.startsWith("b") ? shells : agents).keepUndelivered(id, note.text);
				pending.set(note.key, { note, tries: MAX_WAKES, details: { ids: [id] } });
				pi.sendMessage({ customType: KIND, content: note.text, display: NOTE_SHOWN, details: { key: note.key, ids: [id] } }, { deliverAs: "nextTurn" });
				return;
			}
			pending.set(note.key, { note, tries: 0 });
			if (hub.ctx && !hub.ctx.isIdle() && !running) {
				held.add(note.key);
				if (!heldCheck) {
					heldCheck = setInterval(() => sendHeld(), HELD_CHECK_MS);
					heldCheck.unref();
				}
				return;
			}
			send(note, true);
		},
		changed() {
			const running = [
				agents.activeCount() && `${plural(agents.activeCount(), "subagent")} running`,
				shells.activeCount() && plural(shells.activeCount(), "background command"),
			].filter(Boolean);
			hub.ctx?.ui.setStatus("tasks", running.length ? running.join(", ") : undefined);
			wake();
		},
	};
	const shells = new Shells({
		notify: (note) => hub.notify(note),
		persist: (record) => pi.appendEntry(SHELL_KIND, record),
		changed: () => hub.changed(),
	});
	// Before the subagents' shutdown handler, which can take seconds: a command Pi killed on SIGTERM or
	// SIGHUP is reported as stopped by the restart once this has run, the goal times the shutdown, and
	// no schedule fires while the slower handlers run.
	pi.on("session_shutdown", () => {
		shells.closing();
		goals.shuttingDown();
		schedules.closing();
	});
	const agents = registerSubagents(pi, hub);
	const registerBash = shellTool(pi, shells, () => hub.owner);

	pi.on("session_start", (_event, ctx) => {
		hub.ctx = ctx;
		hub.owner = ctx.sessionManager.getSessionId();
		const child = pi.getFlag(CHILD_FLAG) === true;
		// A child's run ends at its final answer, like a print run: it waits for its own commands.
		oneShot = child || ctx.mode === "print" || ctx.mode === "json";
		registerBash(ctx);
		// Pi's print mode has no SIGINT handler, and commands run in their own process groups, so Ctrl-C
		// would end Pi and leave them running: kill them first, then let the default handler end Pi.
		if (oneShot && !child && !onInterrupt) {
			onInterrupt = () => {
				process.off("SIGINT", onInterrupt!);
				void shells.shutdown();
				void agents.shutdown();
				process.kill(process.pid, "SIGINT");
			};
			process.on("SIGINT", onInterrupt);
		}

		// Rebuild the registries from this session's own records (a forked session does not adopt them).
		const own = <T>(type: string) => {
			const records = new Map<string, T>();
			for (const entry of ctx.sessionManager.getEntries() as any[]) {
				if (entry.type === "custom" && entry.customType === type && entry.data?.owner === hub.owner) records.set(entry.data.id, entry.data);
			}
			return [...records.values()];
		};
		const toReport: (ChildRecord | ShellRecord)[] = [...agents.restore(own<ChildRecord>(KIND)), ...shells.restore(own<ShellRecord>(SHELL_KIND))];
		// Shown with the user's next message; confirmed (and the tasks marked reported) when seen.
		const later = (key: string, text: string, ids: string[]) => {
			pending.set(key, { note: { key, text }, tries: MAX_WAKES, details: { ids } });
			pi.sendMessage({ customType: KIND, content: text, display: NOTE_SHOWN, details: { key, ids } }, { deliverAs: "nextTurn" });
		};
		const stopped = toReport.filter((record) => record.restartNotice);
		for (const [prefix, restart] of [
			["a", (these: (ChildRecord | ShellRecord)[]) => notes.restart(these.map((record) => name(record.id, record.label)))],
			["b", (these: (ChildRecord | ShellRecord)[]) => shellNotes.restart(these.map((record) => ({ who: name(record.id, record.label), file: record.file && existsSync(record.file) ? record.file : undefined })))],
		] as const) {
			const these = stopped.filter((record) => record.id.startsWith(prefix));
			if (!these.length) continue;
			const ids = these.map((record) => record.id);
			const text = [restart(these), ...these.map(keptLine)].filter(Boolean).join("\n\n");
			later(`restart:${ids.join(",")}:${Date.now()}`, text, ids);
		}
		for (const record of toReport) {
			if (record.undelivered) later(`undelivered:${record.id}:${"runs" in record ? record.runs : ""}`, record.undelivered, [record.id]);
		}
	});

	pi.on("session_shutdown", async () => {
		stopHeldCheck();
		childWaits.delete(hub.owner);
		if (onInterrupt) process.off("SIGINT", onInterrupt);
		onInterrupt = undefined;
		await shells.shutdown();
	});

	// Confirmed delivery: a notification is pending until its message is in the transcript.
	const confirmed = (details: { key?: string; ids?: string[] } | undefined) => {
		pending.delete(details?.key ?? "");
		if (details?.ids) {
			agents.restartReported(details.ids);
			shells.restartReported(details.ids);
		}
	};
	pi.on("message_end", (event) => {
		const message = event.message as any;
		if (message.role === "custom" && message.customType === KIND) confirmed(message.details);
	});
	// A re-sent notification can meet its original (left in the queue) in one context.
	pi.on("context", (event) => {
		const messages = dedupe(event.messages);
		return messages ? { messages } : undefined;
	});
	// Esc and RPC's clear_queue drop queued notifications, and one sent as a run ends can miss it: re-send
	// what was not seen. After Esc it is added without starting a run, so the interrupt holds.
	// All but the last are added at once (when idle, Pi appends them without a run); the last starts at
	// most one run, so several stranded notifications cost one run.
	pi.on("agent_start", () => {
		running = true;
	});
	pi.on("agent_settled", (event, ctx) => {
		running = false;
		held.clear();
		stopHeldCheck();
		const entries = [...pending.values()];
		entries.forEach((entry, index) => {
			entry.tries++;
			const triggerTurn = index === entries.length - 1 && !event.aborted && entry.tries <= MAX_WAKES;
			send(entry.note, triggerTurn, entry.details);
			const added = triggerTurn ? undefined : appended(ctx.sessionManager, KIND);
			if (added?.details?.key === entry.note.key) confirmed(added.details);
		});
	});
	// Sends what a compaction or tree summary held, once Pi is idle (it is still compacting while
	// session_compact runs). All but the last are added at once, without a run, as above.
	function sendHeld() {
		if (!held.size || !hub.ctx || !hub.ctx.isIdle() || running) return;
		const entries = [...held].map((key) => pending.get(key)).filter((entry) => entry !== undefined);
		held.clear();
		stopHeldCheck();
		const sessionManager = hub.ctx.sessionManager;
		entries.forEach((entry, index) => {
			const triggerTurn = index === entries.length - 1;
			send(entry.note, triggerTurn, entry.details);
			const added = triggerTurn ? undefined : appended(sessionManager, KIND);
			if (added?.details?.key === entry.note.key) confirmed(added.details);
		});
	}
	pi.on("session_compact", () => void setTimeout(sendHeld, 0));
	pi.on("session_compact_failed", () => sendHeld());
	pi.on("session_tree", () => sendHeld());
	// The note after a compaction. It reads goals when a compaction happens, after registration finishes.
	// Compaction keeps Pi's queue, so notifications waiting in it are not sent again here.
	registerCompactionNote(pi, () => ({
		goal: goals.objective(),
		running: [
			...shells
				.list()
				.filter((record) => record.status === "running")
				.map((record) => `${name(record.id, record.label)}: background command; output: ${record.file}`),
			...agents
				.list()
				.filter((record) => record.status === "running" || record.status === "queued")
				.map((record) => `${name(record.id, record.label)}: subagent`),
		],
		schedules: schedules.list().map(scheduleTexts.line),
	}));
	// After the compaction note's handler: a fresh subagent's prefix is the system messages as sent.
	captureSystem(pi, hub);

	// Print and JSON mode end when the run settles, so the run waits here for running tasks and takes
	// their notifications as messages. Commands left running (say, a server) are named to the model once,
	// so it can stop what it no longer needs. Pi gives this wait no abort signal: a signal stops the tasks.
	const named = new Set<string>();
	const entry = (note: Note) => ({ type: "custom_message" as const, customType: KIND, content: note.text, display: NOTE_SHOWN, details: { key: note.key } });
	pi.on("agent_before_settle", async (event, ctx) => {
		if (!oneShot) return;
		// A child run its parent stopped or interrupted settles at once.
		const parentWait = childWaits.get(hub.owner);
		const aborted = () => parentWait?.aborted === true;
		// Its answer came with its commands still running, so the stop leaves it unfinished.
		const cut = () => {
			if (parentWait && shells.activeCount()) parentWait.cut = true;
		};
		if (aborted()) return cut();
		const running = () => shells.list().filter((record) => record.status === "running");
		if (!printQueue.length && !agents.activeCount() && running().some((record) => !named.has(record.id))) {
			const commands = running();
			for (const record of commands) named.add(record.id);
			const ids = commands.map((record) => record.id).join(",");
			return {
				entries: [...event.entries, entry({ key: `waiting:${ids}`, text: shellNotes.waiting(commands.map((record) => name(record.id, record.label))) })],
				continue: true,
			};
		}
		const active = () => agents.activeCount() + shells.activeCount();
		if (!printQueue.length && !active()) return;
		// A child shares the parent's terminal: the parent sees it running instead.
		if (!printQueue.length && !agents.activeCount() && pi.getFlag(CHILD_FLAG) !== true) {
			process.stderr.write(`mypi: waiting for ${running().map((record) => name(record.id, record.label)).join(", ")}; Ctrl-C stops them.\n`);
			// A tty command may be waiting for a person: show what it last printed.
			for (const record of running().filter((each) => each.tty)) {
				const unread = shells.peek(record.id).trimEnd();
				if (unread) process.stderr.write(`mypi: ${record.id} printed:\n${unread}\n`);
			}
		}
		// SIGINT is handled for the whole run (session_start); Pi's own SIGTERM/SIGHUP handlers wait for
		// this run, so these stop the tasks to end the wait.
		const signals = ["SIGTERM", "SIGHUP"] as const;
		let signalled = false;
		const onSignal = () => {
			for (const each of signals) process.off(each, onSignal);
			// The wait ends now, not when the tasks are counted as stopped: a shutdown stops a subagent
			// without a notification that would wake it again. Pi's session shutdown waits for the stops.
			signalled = true;
			void agents.shutdown();
			void shells.shutdown();
			wake();
		};
		for (const each of signals) process.on(each, onSignal);
		// A child's wait ends when its parent stops or interrupts it (its own messages wait for its next
		// run), or steers a message in (Pi continues with it).
		if (parentWait) {
			parentWait.wake = () => wake();
			parentWait.waiting = Date.now();
		}
		try {
			while (!signalled && !aborted() && !ctx.hasPendingMessages() && !printQueue.length && active()) await new Promise<void>((done) => (wake = done));
		} finally {
			for (const each of signals) process.off(each, onSignal);
			if (parentWait) {
				parentWait.wake = () => {};
				parentWait.waiting = undefined;
			}
			wake = () => {};
		}
		if (signalled) return;
		if (aborted()) return cut();
		if (!printQueue.length) return;
		return { entries: [...event.entries, ...printQueue.splice(0).map(entry)], continue: true };
	});

	// Goals, registered after the boundary handler above so theirs runs second and sees its result.
	const goals = registerGoal(pi, {
		busy: (since) => ({
			others: agents.activeCount() + printQueue.length + [...pending.values()].filter((each) => each.tries < MAX_WAKES).length,
			commands: shells
				.list()
				.filter((record) => record.status === "running")
				.map((record) => name(record.id, record.label)),
			scheduled: schedules.pending(since),
		}),
		child: () => pi.getFlag(CHILD_FLAG) === true,
	});
	// Scheduled prompts (the TUI, or RPC with MYPI_SCHEDULES=1), listed and deleted here. They never keep a
	// one-shot run waiting; the model's own hold an active goal (above).
	const schedules = registerSchedules(pi, { child: () => pi.getFlag(CHILD_FLAG) === true, changed: () => goals.recheck() });
	hub.forkMessages = schedules.rewrite;

	const listText = () =>
		[
			...shells.list().map((record) =>
				[
					`${name(record.id, record.label)}: ${record.status}${record.exitCode !== undefined ? ` (exit code ${record.exitCode})` : ""}${record.tty ? "; tty" : ""}`,
					`output: ${record.file}`,
				].join("; "),
			),
			...agents.list().map((record) =>
				[
					`${name(record.id, record.label)}: ${record.status}`,
					record.activity && `latest: ${record.activity}`,
					record.file && `session file: ${record.file}`,
					record.worktree && `worktree: ${record.worktree.path} (branch ${record.worktree.branch})`,
				]
					.filter(Boolean)
					.join("; "),
			),
			...schedules.list().map(scheduleTexts.line),
		].join("\n") || "No background commands, subagents or schedules in this session.";

	pi.registerTool({
		name: "task_stop",
		label: "Task stop",
		description: STOP_DESCRIPTION,
		parameters: IdParams,
		async execute(_toolCallId, params, signal, _onUpdate, toolCtx) {
			hub.ctx = toolCtx;
			const removed = schedules.remove(params.id, "model");
			if (removed) return result(removed);
			const shell = shells.get(params.id);
			if (shell) {
				const settled = shells.stop(params.id, "parent");
				if (!settled) return result(`${params.id} is not running (${shell.status}).`);
				const unconfirmed = () => shells.unconfirmed(params.id);
				signal?.addEventListener("abort", unconfirmed, { once: true });
				const status = await settled;
				signal?.removeEventListener("abort", unconfirmed);
				if (status === "stopped") return result(`${params.id} stopped. Its output is in ${shell.file}.`);
				return result(`${params.id} had already ended; its message arrives separately.`);
			}
			const settled = agents.stop(params.id, "parent");
			if (!settled) return result(`${params.id} is not running (${agents.get(params.id)?.status}).`);
			// If this call is aborted, its result never reaches the model, so the stop is reported instead.
			const unconfirmed = () => agents.unconfirmed(params.id);
			signal?.addEventListener("abort", unconfirmed, { once: true });
			const status = await settled;
			signal?.removeEventListener("abort", unconfirmed);
			if (status === "stopped") {
				const kept = keptLine(agents.get(params.id));
				return result(`${params.id} stopped. It may have changed files; agent_send can continue it.${kept ? `\n\n${kept}` : ""}`);
			}
			return result(`${params.id} had already ${status === "done" ? "finished; its report" : "failed; the failure"} arrives as a message.`);
		},
	});

	pi.registerTool({
		name: "task_list",
		label: "Task list",
		description: LIST_DESCRIPTION,
		parameters: Type.Object({}),
		async execute() {
			return result(listText());
		},
	});

	pi.registerTool({
		name: "task_send",
		label: "Task send",
		description: SEND_DESCRIPTION,
		parameters: SendParams,
		async execute(_toolCallId, params, signal, _onUpdate, toolCtx) {
			hub.ctx = toolCtx;
			const seconds = Math.min(SEND_WAIT_MAX, Math.max(0, Number(params.wait_seconds ?? SEND_WAIT) || 0));
			const error = params.text ? shells.send(params.id, params.text) : shells.inputError(params.id);
			if (error) throw new Error(error);
			const output = await shells.read(params.id, { fresh: Boolean(params.text), seconds, signal });
			if (output === undefined) throw new Error("aborted");
			return result(output);
		},
	});

	pi.registerCommand("tasks", {
		description: "List this session's background commands, subagents and schedules; /tasks stop <id> stops or deletes one; /tasks stop all stops every background command and subagent; /tasks send <id> types a line into a tty command",
		handler: async (args, commandCtx) => {
			const [verb, id] = args.trim().split(/\s+/);
			if (verb === "send" && id) {
				const unable = shells.inputError(id);
				if (unable) return commandCtx.ui.notify(unable, "error");
				// Typed by the user straight into the terminal: not through the model or the session file.
				const line = await commandCtx.ui.input(`Type a line for ${id} (sent with Enter; shown on screen while typed)`);
				if (line === undefined) return;
				const error = shells.send(id, `${line}\n`, false);
				commandCtx.ui.notify(error ?? `Sent to ${id}.`, error ? "error" : "info");
				return;
			}
			if (verb === "stop" && id === "all") {
				const ids = [
					...shells.list().filter((record) => record.status === "running").map((record) => record.id),
					...agents.list().filter((record) => record.status === "running" || record.status === "queued").map((record) => record.id),
				];
				for (const each of ids) quiet.add(each);
				// Each end is reported before its stop resolves, so what is left in `quiet` never ended here.
				await Promise.allSettled(ids.map((each) => (shells.get(each) ? shells.stop(each, "user") : agents.stop(each, "user"))));
				for (const each of ids) quiet.delete(each);
				return commandCtx.ui.notify(ids.length ? `Stopped ${ids.join(", ")}.` : "Nothing is running.", "info");
			}
			if (verb === "stop" && id) {
				const removed = schedules.remove(id, "user");
				if (removed) return commandCtx.ui.notify(removed, "info");
				try {
					const stopping = shells.get(id) ? shells.stop(id, "user") : agents.stop(id, "user");
					commandCtx.ui.notify(stopping ? `Stopping ${id}.` : `${id} is not running.`, "info");
				} catch (error) {
					commandCtx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}
			commandCtx.ui.notify(listText(), "info");
		},
	});
}
