// mypi's scheduled prompts: a prompt that starts a turn in this session at a cron time, once or
// repeatedly. Set by the user with `/schedule`, or by the model with `schedule_create` (the user is
// shown each one); listed and deleted with the task tools (tasks.ts registers this and owns those).
// Design: docs/scheduled-prompts.md. Pure rules and the model-facing text live in schedule-core.ts.
//
// In the interactive TUI, and in RPC mode when the host sets MYPI_SCHEDULES=1. That host keeps the
// process running while it has schedules and runs one process per session file (two would each fire
// every schedule). Print and JSON mode end when the run settles. Elsewhere saved schedules are listed
// but never fired or changed.
//
// Tests: MYPI_TEST_SCHEDULE_CLOCK names a file holding a clock offset in ms; it enables schedules in
// any mode, moves their clock by the offset, and re-arms the timer every 200 ms.
import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { result } from "./agent.ts";
import { appended } from "./agent-helpers.ts";
import {
	CREATE_DESCRIPTION,
	type Delivery,
	type Notice,
	localTime,
	type ScheduleRecord,
	Schedules,
	scheduleNotices,
	scheduleParams,
	scheduleTexts,
} from "./schedule-core.ts";

/** The custom entry type of schedule records. */
export const SCHEDULE_KIND = "mypi-schedule";
/** The custom entry type of a delivery cancelled while queued: `{ owner, id, due }`. */
const CANCEL_KIND = "mypi-schedule-cancel";
/** The custom message type of a note to the model about a schedule the user changed. */
const NOTE_KIND = "mypi-schedule-note";
/** The custom message type of a delivered prompt. */
export const SCHEDULED_PROMPT_KIND = "mypi-scheduled-prompt";
const TEST_CLOCK = process.env.MYPI_TEST_SCHEDULE_CLOCK;
const HOSTED = process.env.MYPI_SCHEDULES === "1";
const clock = () => Date.now() + (TEST_CLOCK ? Number(readFileSync(TEST_CLOCK, "utf8")) || 0 : 0);
/** The timer wakes at least this often: Node's timers drift across a suspended machine. */
const REARM_MS = TEST_CLOCK ? 200 : 60_000;
/** A delivery sent while idle and not seen after this long started no run (no model, say). */
const UNSEEN_MS = 60_000;

const CreateParams = Type.Object({
	cron: Type.String({ description: scheduleParams.cron }),
	recurring: Type.Boolean({ description: scheduleParams.recurring }),
	prompt: Type.String({ description: scheduleParams.prompt }),
});

export interface ScheduleHost {
	/** Whether this session is a subagent (decided at session_start). */
	child(): boolean;
	/** Called after the schedules change (one made, run, or removed). */
	changed?(): void;
}

/** What tasks.ts needs: the schedules to list, and deletion for task_stop and `/tasks stop`. */
export interface ScheduleList {
	/** Messages with cancelled deliveries replaced, as requests carry them (for a forked subagent's seed). */
	rewrite(messages: any[]): any[];
	list(): ScheduleRecord[];
	/** The ids of the model's schedules made at or after `since` that can fire here; none when inactive. */
	pending(since: number | undefined): string[];
	/**
	 * Deletes one: a message for the caller, or undefined when there is no schedule by that id. When the
	 * user deletes one (`/tasks stop`), the model is told with the user's next message.
	 */
	remove(id: string, by: "user" | "model"): string | undefined;
	/** The session is shutting down: nothing fires from now on (tasks.ts's first shutdown handler calls this). */
	closing(): void;
}

/**
 * Whether Pi has not written this session's file yet: it does so with the first user or assistant
 * message, so a schedule or goal saved before then is lost if Pi quits first.
 */
export function unsaved(ctx: ExtensionContext): boolean {
	const session = ctx.sessionManager;
	return (
		session.getSessionFile() !== undefined &&
		!session.getEntries().some((entry: any) => entry.type === "message" && (entry.message?.role === "user" || entry.message?.role === "assistant"))
	);
}

export function registerSchedules(pi: ExtensionAPI, host: ScheduleHost): ScheduleList {
	let ctx: ExtensionContext | undefined;
	// Whether schedules fire and change here (the TUI, a host's RPC, or the test switch), and whether the tool is in.
	let active = false;
	let registered = false;
	// A run is going: from agent_start to agent_settled.
	let running = false;
	// The session's shutdown has begun: its slower handlers (stopping subagents) must not see a run start.
	let closed = false;
	let timer: NodeJS.Timeout | undefined;
	// Deliveries sent and not yet seen in the transcript: when sent, and whether into a run.
	const sent = new Map<string, { at: number; due: number; intoRun: boolean }>();
	// Deliveries cancelled while queued, as "id:due". Only Esc clears Pi's queue: after an abort for
	// /compact, or a task_stop, a queued follow-up is still delivered later, so the context handler
	// replaces it with a line saying it was cancelled. Saved, so the request stays the same after a resume.
	const cancelled = new Set<string>();
	const cancel = (id: string) => {
		const each = sent.get(id);
		if (!each) return;
		sent.delete(id);
		cancelled.add(`${id}:${each.due}`);
		pi.appendEntry(CANCEL_KIND, { owner: schedules.owner, id, due: each.due });
	};

	const notify = (text: string, level: "info" | "warning" = "info") => ctx?.ui.notify(text, level);
	// The model, which saw the schedule made or delivered, is told when it goes away by other means. The
	// note is added to the transcript, at the end of the current turn during a run (no extra request);
	// during a compaction outside a run, with the next message instead. That check also catches a run
	// starting before agent_start, where the note may wait one run longer: rare, and harmless.
	const tell = (text: string) => {
		const compacting = ctx !== undefined && !ctx.isIdle() && !running;
		pi.sendMessage({ customType: NOTE_KIND, content: text, display: false }, compacting ? { deliverAs: "nextTurn" } : { triggerTurn: false });
	};
	const announce = (notice: Notice | undefined, level: "info" | "warning" = "warning") => {
		if (!notice) return;
		notify(notice.user, level);
		if (notice.model) tell(notice.model);
	};
	const schedules = new Schedules({ persist: (record) => pi.appendEntry(SCHEDULE_KIND, record), now: clock, notice: (notice) => announce(notice) });
	const status = () => {
		host.changed?.();
		if (!ctx || !active) return;
		const count = schedules.list().length;
		const next = schedules.nextDue();
		ctx.ui.setStatus("schedule", count ? `${count} schedule${count === 1 ? "" : "s"}${next ? `, next ${localTime(new Date(next))}` : ""}` : undefined);
	};

	const confirm = (details: { id?: string; due?: number } | undefined) => {
		const id = details?.id;
		if (!id || sent.get(id)?.due !== details?.due || !sent.delete(id)) return;
		const record = schedules.get(id);
		schedules.delivered(id);
		if (record?.recurring && !schedules.get(id)) notify(scheduleNotices.expired(id));
		status();
		arm();
	};
	const dropped = (id: string) => {
		cancel(id);
		announce(schedules.dropped(id));
	};

	// Sends what is due. Idle: the last one starts a turn (the others are appended first, without one).
	// During a run: follow-ups, read when the run would otherwise stop. During a compaction outside a
	// run: nothing; session_compact, session_compact_failed and the re-arm check again.
	function fire() {
		if (!active || !ctx || closed) return;
		const idle = ctx.isIdle();
		if (!idle && !running) return;
		// A delivery that started no run (no model, say) is never seen: skip it, like a dropped one.
		if (idle) for (const [id, each] of sent) if (Date.now() - each.at > UNSEEN_MS) dropped(id);
		const now = clock();
		const due = schedules.takeDue();
		due.forEach((delivery: Delivery, index) => {
			const { id } = delivery.record;
			const triggerTurn = !idle || index === due.length - 1;
			sent.set(id, { at: Date.now(), due: delivery.due, intoRun: !idle });
			pi.sendMessage(
				{ customType: SCHEDULED_PROMPT_KIND, content: scheduleTexts.delivered(delivery, now), display: true, details: { id, due: delivery.due } },
				{ deliverAs: "followUp", triggerTurn },
			);
			if (!triggerTurn) confirm(appended(ctx!.sessionManager, SCHEDULED_PROMPT_KIND)?.details);
		});
		status();
	}

	function arm() {
		clearTimeout(timer);
		timer = undefined;
		if (!active || closed) return;
		const next = schedules.nextDue();
		// During a compaction outside a run nothing is sent, so a due schedule would wake the timer at
		// once, over and over: session_compact and session_compact_failed send it instead.
		const compacting = ctx !== undefined && !ctx.isIdle() && !running;
		const delay = compacting ? REARM_MS : Math.min(REARM_MS, Math.max(0, (next ?? Infinity) - clock()));
		timer = setTimeout(tick, delay);
		timer.unref();
	}
	function tick() {
		fire();
		arm();
	}

	function create(input: { cron: string; recurring: boolean; prompt: string; by: "user" | "model" }) {
		const record = schedules.add(schedules.draft(input));
		if (ctx && unsaved(ctx)) notify(scheduleNotices.unsaved(record.id), "warning");
		status();
		arm();
		return record;
	}

	function register() {
		if (registered) return;
		registered = true;
		pi.registerTool({
			name: "schedule_create",
			label: "Schedule",
			description: CREATE_DESCRIPTION,
			parameters: CreateParams,
			async execute(_toolCallId, params, _signal, _onUpdate, toolCtx) {
				ctx = toolCtx;
				const record = create({ cron: params.cron, recurring: params.recurring, prompt: params.prompt, by: "model" });
				// No confirmation, as in Claude Code; the user is shown every schedule the model makes.
				notify(scheduleNotices.created(record));
				return result(scheduleTexts.created(record, clock()));
			},
		});
		pi.registerCommand("schedule", {
			description: "Schedule a prompt: /schedule [once] <minute hour day month weekday> <prompt>; /schedule alone lists them; /tasks stop <id> deletes one",
			handler: async (args, commandCtx) => {
				ctx = commandCtx;
				const text = args.trim();
				if (!text) {
					const lines = schedules.list().map(scheduleTexts.line);
					return commandCtx.ui.notify(lines.join("\n") || "No schedules in this session.", "info");
				}
				const match = /^(?:(once)\s+)?(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\S[\s\S]*)$/.exec(text);
				if (!match) return commandCtx.ui.notify("Usage: /schedule [once] <minute hour day month weekday> <prompt>", "error");
				try {
					const record = create({ cron: match[2]!, recurring: !match[1], prompt: match[3]!.trim(), by: "user" });
					commandCtx.ui.notify(scheduleTexts.created(record, clock()), "info");
				} catch (error) {
					commandCtx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
			},
		});
	}

	pi.on("session_start", (_event, startCtx) => {
		ctx = startCtx;
		closed = false;
		const child = host.child();
		active = !child && (startCtx.mode === "tui" || (startCtx.mode === "rpc" && HOSTED) || TEST_CLOCK !== undefined);
		if (active) {
			register();
			// Declared for the whole session, like goal_update: a changing tool list misses the prompt cache.
			const tools = pi.getActiveTools();
			if (!tools.includes("schedule_create")) pi.setActiveTools([...tools, "schedule_create"]);
		}
		schedules.owner = startCtx.sessionManager.getSessionId();
		sent.clear();
		cancelled.clear();
		// Session-level records, kept only if this session made them: a fork does not adopt them. A
		// cancellation is kept whoever made it: it describes a message a fork copies with the transcript.
		const saved: ScheduleRecord[] = [];
		if (!child) {
			for (const entry of startCtx.sessionManager.getEntries() as any[]) {
				if (entry.type !== "custom") continue;
				if (entry.customType === CANCEL_KIND) cancelled.add(`${entry.data?.id}:${entry.data?.due}`);
				if (entry.customType === SCHEDULE_KIND && entry.data?.owner === schedules.owner) saved.push(entry.data);
			}
		}
		for (const notice of schedules.restore(saved, active)) announce(notice);
		status();
		arm();
	});
	// /tree restores the tool list from the transcript, which can switch the tool off. Its summary held
	// what fell due (like a compaction), so check now; a cancelled or failed summary has the re-arm.
	pi.on("session_tree", () => {
		if (!active) return;
		const tools = pi.getActiveTools();
		if (!tools.includes("schedule_create")) pi.setActiveTools([...tools, "schedule_create"]);
		tick();
	});
	pi.on("session_shutdown", () => {
		clearTimeout(timer);
		timer = undefined;
	});

	// Confirmed delivery: a prompt is delivered once its message is in the transcript.
	pi.on("message_end", (event) => {
		const message = event.message as any;
		if (message.role === "custom" && message.customType === SCHEDULED_PROMPT_KIND) confirm(message.details);
	});

	pi.on("agent_start", () => {
		running = true;
	});
	// The run is over: a follow-up sent into it and not seen was dropped (Esc cleared it, or an abort left
	// it queued), and is skipped rather than re-sent. Then anything that fell due meanwhile goes out,
	// unless the user interrupted: the timer sends it later.
	pi.on("agent_settled", (event) => {
		running = false;
		for (const [id, each] of sent) if (each.intoRun) dropped(id);
		if (event.aborted) arm();
		else tick();
	});
	// Pi is still compacting while session_compact runs; check once it is done.
	pi.on("session_compact", () => void setTimeout(tick, 0));
	pi.on("session_compact_failed", () => tick());
	// Accepted limits: the TUI still shows a drained leftover with its text, and a compaction summarizes
	// the stored messages, so its summary may restate a cancelled prompt.
	const rewrite = (messages: any[]) => {
		if (!cancelled.size) return messages;
		let changed = false;
		const rewritten = messages.map((message: any) => {
			if (message.role !== "custom" || message.customType !== SCHEDULED_PROMPT_KIND || !cancelled.has(`${message.details?.id}:${message.details?.due}`)) return message;
			changed = true;
			return { ...message, content: scheduleTexts.cancelled(message.details.id) };
		});
		return changed ? rewritten : messages;
	};
	pi.on("context", (event) => {
		const messages = rewrite(event.messages);
		return messages !== event.messages ? { messages } : undefined;
	});

	return {
		rewrite,
		list: () => schedules.list(),
		pending: (since) =>
			active && since !== undefined
				? schedules
						.list()
						.filter((record) => record.by === "model" && record.next !== undefined && record.createdAt >= since)
						.map((record) => record.id)
				: [],
		remove(id, by) {
			if (!schedules.get(id)) return undefined;
			if (!active) return scheduleTexts.inactive(id);
			cancel(id);
			schedules.remove(id);
			if (by === "user") tell(scheduleTexts.deletedByUser(id));
			status();
			arm();
			return scheduleTexts.removed(id);
		},
		closing() {
			closed = true;
			clearTimeout(timer);
			timer = undefined;
		},
	};
}
