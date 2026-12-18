// The lifecycle of mypi's background subagents, free of Pi imports so tests can drive it with a fake
// session. agent.ts supplies the Pi side (sessions, worktrees, delivery, persistence) as a Backend.
//
// Every run of a child is one async function (`run`) that ends in `settle`, which sets the final status
// once and sends at most one notification, so every way a run ends is reported exactly once.
import { cut, firstMessage, name, notes, slots } from "./agent-helpers.ts";

export type Status = "queued" | "running" | "done" | "failed" | "stopped";

/** What is saved about a child in the parent session (one custom entry per change). */
export interface ChildRecord {
	id: string;
	label: string;
	task: string;
	status: Status;
	runs: number;
	owner: string;
	tools: string[];
	fork?: boolean;
	/** Started read-only: no edit or write tool, and told not to change anything. */
	readOnly?: boolean;
	model?: string;
	thinking?: string;
	file?: string;
	worktree?: { path: string; branch: string; base: string; repo: string; prefix: string; created?: boolean };
	/** Its task has not been sent yet (stopped while it started): its next run starts with the task. */
	unsent?: boolean;
	/** Stopped by a parent shutdown and not yet reported. */
	restartNotice?: boolean;
	/** A notification the parent's shutdown kept from being delivered; delivered on the next start. */
	undelivered?: string;
	activity?: string;
}

export interface Last {
	/** A final answer: the model stopped without calling a tool. */
	final: boolean;
	stopReason?: string;
	errorMessage?: string;
	text: string;
}

/** One run's view of a child's Pi session. */
export interface Session {
	/** Started without earlier conversation (a new child, or one whose session file was never written). */
	fresh: boolean;
	/** Put before the task in a fresh session's first message (agent-helpers.ts's `leadNote`). */
	lead?: string;
	prompt(text: string): Promise<void>;
	/** Queues a message the child reads after its current step. */
	steer(text: string): Promise<void>;
	abort(): Promise<void>;
	/** Takes the messages still queued in the session. */
	drain(): string[];
	last(): Last | undefined;
	/** Since when the run has waited for its own background commands, while it does. */
	waiting?(): number | undefined;
	file(): string | undefined;
	dispose(): Promise<void>;
}

export interface Hooks {
	output(): void;
	toolStart(id: string, tool: string): void;
	toolEnd(id: string): void;
	usage(usage: any): void;
}

export interface Note {
	key: string;
	text: string;
}

export interface Backend {
	open(record: ChildRecord, hooks: Hooks): Promise<Session>;
	/** After each run: removes a clean worktree, or returns the note naming a kept one. */
	finish(record: ChildRecord): Promise<string | undefined>;
	notify(note: Note): void;
	persist(record: ChildRecord): void;
	changed(): void;
	usage(record: ChildRecord, usage: any): void;
}

export const IDLE_MINUTES = 10;
export const TOOL_MINUTES = 30;
const MINUTE = 60_000;

type StopBy = "parent" | "unconfirmed" | "user" | "shutdown";
// `seedLost`: a fork whose starting conversation a restart lost (agent-helpers.ts's `forkStart`).
type Outcome = { status: "done"; report: string; cutOff?: boolean } | { status: "failed"; error: string; seedLost?: boolean } | { status: "stopped" };

interface Live {
	record: ChildRecord;
	inbox: string[];
	sends: Set<Promise<void>>;
	session?: Session;
	wait: AbortController;
	stop?: StopBy;
	settled: Promise<Status>;
	resolve: (status: Status) => void;
	tools: Map<string, { tool: string; since: number }>;
	lastAt: number;
	idleNoted: boolean;
	toolNoted: boolean;
	/** The child's wait for its own background commands that tick last saw, by its start. */
	waitSince?: number;
	stalls: number;
	usage?: any;
}

const active = (status: Status) => status === "queued" || status === "running";

/** Adds every number in `more` into `into`, recursively (usage and its cost breakdown). */
function addUsage(into: any, more: any): any {
	const sum = into ?? {};
	for (const [key, value] of Object.entries(more ?? {})) {
		if (typeof value === "number") sum[key] = (sum[key] ?? 0) + value;
		else if (value && typeof value === "object") sum[key] = addUsage(sum[key], value);
	}
	return sum;
}

function outcomeOf(last: Last | undefined): Outcome {
	if (last?.stopReason === "aborted") return { status: "stopped" };
	if (last?.stopReason === "error") return { status: "failed", error: last.errorMessage ?? "the model request failed" };
	return { status: "done", report: last?.text ?? "", ...(last?.stopReason === "length" ? { cutOff: true } : {}) };
}

export class Agents {
	private readonly live = new Map<string, Live>();
	// The highest id number handed out by nextId.
	private issued = 0;
	private readonly queue;
	private readonly backend: Backend;
	private readonly now: () => number;
	private closed = false;

	constructor(backend: Backend, limit = 4, now = () => Date.now()) {
		this.backend = backend;
		this.queue = slots(limit);
		this.now = now;
	}

	/**
	 * Loads saved children. Ones a shutdown or crash left queued or running become stopped. Returns the
	 * children to report on this start: stopped by the restart, or with an undelivered notification.
	 */
	restore(records: ChildRecord[]): ChildRecord[] {
		for (const record of records) {
			if (active(record.status)) {
				record.status = "stopped";
				record.restartNotice = true;
				this.persist(record);
			}
			this.live.set(record.id, this.fresh(record));
		}
		return records.filter((record) => record.restartNotice || record.undelivered);
	}

	/** Saves a notification sent to wait for the user's next message, until restartReported clears it. */
	keepUndelivered(id: string, text: string) {
		const record = this.live.get(id)?.record;
		if (!record) return;
		record.undelivered = text;
		this.persist(record);
	}

	restartReported(ids: string[]) {
		for (const id of ids) {
			const record = this.live.get(id)?.record;
			if (record?.restartNotice || record?.undelivered) {
				record.restartNotice = false;
				record.undelivered = undefined;
				this.persist(record);
			}
		}
	}

	/**
	 * A new id, never one handed out before: a call with `isolation` awaits git between taking its id and
	 * starting, so a parallel call must not take the same one.
	 */
	nextId(): string {
		const used = [...this.live.keys()].map((id) => Number(id.slice(1)) || 0);
		this.issued = Math.max(this.issued, ...used) + 1;
		return `a${this.issued}`;
	}

	get(id: string): ChildRecord | undefined {
		return this.live.get(id)?.record;
	}

	list(): ChildRecord[] {
		return [...this.live.values()].map((live) => live.record);
	}

	/** Children queued or running. */
	activeCount(): number {
		return this.list().filter((record) => active(record.status)).length;
	}

	start(record: ChildRecord) {
		if (this.closed) throw new Error("This session is closing; subagents can no longer be started or messaged.");
		const live = this.fresh(record);
		this.live.set(record.id, live);
		this.launch(live);
	}

	/**
	 * Sends a message: a running child reads it after its current step (with `interrupt`, now), a
	 * queued one when it starts, and a finished one continues its conversation with it.
	 */
	send(id: string, message: string, interrupt: boolean): "queued" | "steered" | "interrupted" | "continued" {
		const live = this.must(id);
		const status = live.record.status;
		if (status === "queued") {
			live.inbox.push(message);
			return "queued";
		}
		if (status === "running") {
			const session = live.session;
			if (!session) {
				// Starting or ending: the run takes the inbox when it next checks.
				live.inbox.push(message);
				return interrupt ? "interrupted" : "steered";
			}
			if (interrupt) {
				live.inbox.push(message);
				void session.abort();
				return "interrupted";
			}
			const sent: Promise<void> = session
				.steer(message)
				.catch(() => void live.inbox.push(message))
				.finally(() => live.sends.delete(sent));
			live.sends.add(sent);
			return "steered";
		}
		live.inbox.push(message);
		this.launch(live);
		return "continued";
	}

	/**
	 * Stops a queued or running child and resolves with its final status, which is "done" when it had
	 * already finished. Returns undefined when the child was not running.
	 */
	stop(id: string, by: "parent" | "user"): Promise<Status> | undefined {
		const live = this.must(id);
		if (!active(live.record.status)) return undefined;
		live.stop = by;
		live.wait.abort();
		void live.session?.abort();
		return live.settled;
	}

	/** The parent stop was not confirmed to the model (its call was aborted), so a notice follows. */
	unconfirmed(id: string) {
		const live = this.live.get(id);
		if (live?.stop === "parent") live.stop = "unconfirmed";
	}

	/** Sends the stall notices that are due. Called on a timer. */
	tick() {
		const now = this.now();
		for (const live of this.live.values()) {
			if (live.record.status !== "running" || !live.session) continue;
			const who = name(live.record.id, live.record.label);
			// Waiting for its own background commands is like running a tool, not like being idle: each
			// wait may get its notice, and the end of one is activity.
			const waiting = live.session.waiting?.();
			if (waiting !== live.waitSince) {
				if (waiting !== undefined) live.toolNoted = false;
				else {
					live.lastAt = now;
					live.idleNoted = false;
				}
				live.waitSince = waiting;
			}
			const oldest = [...live.tools.values()].sort((a, b) => a.since - b.since)[0] ?? (waiting === undefined ? undefined : { tool: "its background commands", since: waiting });
			let text: string | undefined;
			if (oldest) {
				if (!live.toolNoted && now - oldest.since >= TOOL_MINUTES * MINUTE) {
					live.toolNoted = true;
					text = notes.longTool(who, oldest.tool, TOOL_MINUTES);
				}
			} else if (!live.idleNoted && now - live.lastAt >= IDLE_MINUTES * MINUTE) {
				live.idleNoted = true;
				text = notes.idle(who, IDLE_MINUTES);
			}
			if (text) this.backend.notify({ key: `${live.record.id}:${live.record.runs}:stall:${++live.stalls}`, text });
		}
	}

	/** Stops every child for a parent shutdown; they are reported on the session's next start. */
	async shutdown(timeoutMs = 5_000) {
		this.closed = true;
		const running = [...this.live.values()].filter((live) => active(live.record.status));
		for (const live of running) {
			live.stop = "shutdown";
			live.record.restartNotice = true;
			this.persist({ ...live.record, status: "stopped" });
			live.wait.abort();
			void live.session?.abort();
		}
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([
			Promise.all(running.map((live) => live.settled)),
			new Promise((done) => (timer = setTimeout(done, timeoutMs))),
		]);
		clearTimeout(timer);
	}

	private fresh(record: ChildRecord): Live {
		let resolve!: (status: Status) => void;
		const settled = new Promise<Status>((done) => (resolve = done));
		resolve(record.status);
		return {
			record,
			inbox: [],
			sends: new Set(),
			wait: new AbortController(),
			settled,
			resolve,
			tools: new Map(),
			lastAt: this.now(),
			idleNoted: false,
			toolNoted: false,
			stalls: 0,
		};
	}

	private must(id: string): Live {
		if (this.closed) throw new Error("This session is closing; subagents can no longer be started or messaged.");
		const live = this.live.get(id);
		if (!live) throw new Error(`No task ${id}. task_list shows this session's background commands and subagents.`);
		return live;
	}

	private persist(record: ChildRecord) {
		try {
			this.backend.persist(record);
		} catch {
			// The parent session can be gone during shutdown; the next start treats the child as stopped.
		}
	}

	// The parent's UI is gone once its session closes.
	private changed() {
		if (this.closed) return;
		try {
			this.backend.changed();
		} catch {}
	}

	private launch(live: Live) {
		live.record.status = "queued";
		live.record.runs++;
		live.stop = undefined;
		live.wait = new AbortController();
		live.settled = new Promise<Status>((done) => (live.resolve = done));
		live.usage = undefined;
		live.tools.clear();
		live.idleNoted = live.toolNoted = false;
		this.persist(live.record);
		this.changed();
		// run() handles its own errors; this guard keeps a late failure from ending the process.
		void this.run(live).catch(() => {});
	}

	private hooks(live: Live): Hooks {
		const touch = (activity: string) => {
			live.lastAt = this.now();
			live.idleNoted = false;
			live.record.activity = `${activity} at ${new Date(live.lastAt).toISOString()}`;
		};
		return {
			output: () => touch("model output"),
			toolStart: (id, tool) => {
				touch(`started ${tool}`);
				live.tools.set(id, { tool, since: live.lastAt });
				live.toolNoted = false;
			},
			toolEnd: (id) => {
				touch(`finished ${live.tools.get(id)?.tool ?? "a tool"}`);
				live.tools.delete(id);
			},
			usage: (usage) => (live.usage = addUsage(live.usage, usage)),
		};
	}

	private async run(live: Live) {
		const record = live.record;
		if (!(await this.queue.acquire(live.wait.signal))) return this.settle(live, { status: "stopped" });
		let session: Session | undefined;
		let outcome: Outcome;
		try {
			record.status = "running";
			live.lastAt = this.now();
			this.persist(record);
			this.changed();
			session = await this.backend.open(record, this.hooks(live));
			record.file = session.file() ?? record.file;
			if (live.stop) throw new Error("stopped");
			live.session = session;
			const inbox = live.inbox.splice(0);
			// A new conversation starts with the task (a continued child whose conversation was never saved
			// starts over with it, and one stopped before its task went out gets it now).
			const first = session.fresh || record.unsent;
			const task = firstMessage(record.task, record.fork, session.lead);
			let text = (first ? [task, ...inbox] : inbox).join("\n\n");
			// Saved now: after a crash mid-run, a continuation must not send the task again.
			if (first && record.unsent) {
				record.unsent = undefined;
				this.persist(record);
			}
			let finished = false;
			for (;;) {
				await session.prompt(text);
				while (live.sends.size) await Promise.all([...live.sends]);
				if (live.stop) break;
				// Messages that arrived after the child's last look at its queue start another prompt.
				const more = [...session.drain(), ...live.inbox.splice(0)];
				if (!more.length) {
					finished = true;
					live.session = undefined;
					break;
				}
				text = more.join("\n\n");
			}
			live.session = undefined;
			// A stop that came after the child's final answer (while Pi finished the run) does not undo it.
			const last = session.last();
			outcome = finished || last?.final ? outcomeOf(last) : { status: "stopped" };
		} catch (error) {
			live.session = undefined;
			const message = error instanceof Error ? error.message : String(error);
			const seedLost = (error as any)?.seedLost === true;
			outcome = live.stop ? { status: "stopped" } : { status: "failed", error: session ? message : `could not start: ${message}`, seedLost };
		}
		await session?.dispose().catch(() => {});
		this.queue.release();
		record.file = session?.file() ?? record.file;
		// Also after a failed start: the worktree may have been made before the failure.
		const kept = await this.backend.finish(record).catch(() => undefined);
		this.settle(live, outcome, kept, session !== undefined);
	}

	private settle(live: Live, outcome: Outcome, kept?: string, opened = false) {
		const record = live.record;
		const by = live.stop;
		record.status = outcome.status;
		record.restartNotice = by === "shutdown" && outcome.status === "stopped";
		if (live.usage) {
			try {
				this.backend.usage(record, live.usage);
			} catch {}
		}
		this.changed();

		const who = name(record.id, record.label);
		let text: string | undefined;
		if (outcome.status === "done") text = notes.finished(who, cut(outcome.report, record.file)) + (outcome.cutOff ? `\n\n${notes.cutOff}` : "");
		else if (outcome.status === "failed") text = outcome.seedLost ? notes.seedLost(who) : notes.failed(who, outcome.error);
		else if (by === "user") text = notes.stoppedByUser(who);
		else if (by !== "parent" && by !== "shutdown") text = notes.stopped(who);
		if (text && kept) text += `\n\n[${kept}]`;
		if (text && this.closed) {
			// Finished or failed while the parent closed: kept for the session's next start.
			record.undelivered = text;
			text = undefined;
		}
		this.persist(record);
		if (text) {
			try {
				this.backend.notify({ key: `${record.id}:${record.runs}`, text });
			} catch {}
		}
		live.resolve(outcome.status);
		// A message sent while a run was ending continues the child. Not after a stop (even one that came
		// after the final answer, which still reports done), and not after a failed start, so a child that
		// cannot start is not retried in a loop. A message left here goes with the next continuation.
		if (live.inbox.length && !this.closed && !by && (outcome.status === "done" || (outcome.status === "failed" && opened))) this.launch(live);
	}
}
