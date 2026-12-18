// Pure helpers of the subagent extension, kept free of Pi imports so tests can load them directly.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Lets at most `limit` holders run at once. A freed slot passes straight to the oldest waiter, and a
 * waiter whose signal is or becomes aborted is dropped (`acquire` resolves false).
 */
export function slots(limit: number) {
	let running = 0;
	const waiting = new Set<() => void>();
	const acquire = (signal?: AbortSignal) =>
		new Promise<boolean>((done) => {
			if (signal?.aborted) return done(false);
			if (running < limit) {
				running++;
				return done(true);
			}
			const start = () => {
				signal?.removeEventListener("abort", drop);
				done(true);
			};
			const drop = () => {
				waiting.delete(start);
				done(false);
			};
			waiting.add(start);
			signal?.addEventListener("abort", drop, { once: true });
		});
	const release = () => {
		const next = waiting.values().next().value;
		if (next) {
			waiting.delete(next);
			next();
		} else running--;
	};
	return { acquire, release };
}

// Pi's isLocalPath (utils/paths.js): these prefixes name package sources or URLs, not files.
const NON_LOCAL = ["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"];

/** Resolves a CLI resource path the way Pi's CLI does (resolvePath: `~`, `file://`, relative). */
export function cliPath(value: string, cwd = process.cwd(), home = homedir()): string {
	const trimmed = value.trim();
	if (NON_LOCAL.some((prefix) => trimmed.startsWith(prefix))) return value;
	let path = value;
	if (path === "~") path = home;
	else if (path.startsWith("~/")) path = join(home, path.slice(2));
	else if (path.startsWith("file://")) path = fileURLToPath(path);
	return resolve(cwd, path);
}

/** The custom message type of notifications and the custom entry type of registry records. */
export const KIND = "mypi-agent";

/**
 * The custom message just sent, if Pi already appended it. Sent while no run is going and without
 * starting one, a message is appended at once, and Pi reports no message_end for it to extensions, so a
 * sender waiting for that event to confirm delivery checks the transcript instead.
 */
export function appended(entries: { getLeafEntry(): any }, customType: string): any {
	const leaf = entries.getLeafEntry();
	return leaf?.type === "custom_message" && leaf.customType === customType ? leaf : undefined;
}

/**
 * A child run's wait for its own background commands (tasks.ts), by the child's session id. Pi gives
 * that wait no abort signal, so the parent's stop or interrupt marks the run aborted and ends the wait
 * here, and a message steered in wakes it. The mark is reset when the parent prompts the child, so an
 * abort Pi missed (it came before Pi's run began) still keeps that run from waiting. On globalThis: the
 * parent's and a child's extension modules may be loaded as separate instances.
 */
export const childWaits: Map<string, ChildWait> = ((globalThis as any)[Symbol.for("mypi.childWaits")] ??= new Map());
export interface ChildWait {
	aborted: boolean;
	/** An abort ended or skipped the wait while commands ran: the answer before it is not final. */
	cut: boolean;
	/** Since when the run has waited for its own background commands, while it does. */
	waiting?: number;
	wake(): void;
}

/**
 * The conversation a forked child starts from: the parent's context up to, not including, the
 * assistant message that holds the `agent` call (or the call it was made from), without subagent
 * notifications (they are about the parent's children), and with summaries turned into plain context
 * messages a session can store, holding the text the parent's requests carry (`toLlm`, Pi's
 * `convertToLlm`), so the child's history starts like the parent's.
 */
export function forkSeed(messages: any[], toolCallId: string, toLlm: (messages: any[]) => any[]): any[] {
	const holder = messages.findLastIndex(
		(message) =>
			message.role === "assistant" &&
			// A call made from another tool (codemode) has the id `<calling id>/<n>`.
			message.content?.some?.((part: any) => part.type === "toolCall" && (part.id === toolCallId || toolCallId.startsWith(`${part.id}/`))),
	);
	const kept = holder === -1 ? messages : messages.slice(0, holder);
	return kept
		.filter((message) => !(message.role === "custom" && message.customType === KIND))
		.map((message) =>
			message.role === "compactionSummary" || message.role === "branchSummary"
				? { role: "custom", customType: "mypi-agent-summary", content: toLlm([message])[0].content, display: false, timestamp: message.timestamp }
				: message,
		);
}

/**
 * Drops repeated subagent notifications (a re-sent one can meet its original in the same context).
 * The latest copy is kept, so a context never loses its trailing message.
 */
export function dedupe(messages: any[]): any[] | undefined {
	const keyOf = (message: any) => (message.role === "custom" && message.customType === KIND ? message.details?.key : undefined);
	const last = new Map<string, number>();
	messages.forEach((message, index) => {
		const key = keyOf(message);
		if (key !== undefined) last.set(key, index);
	});
	const kept = messages.filter((message, index) => {
		const key = keyOf(message);
		return key === undefined || last.get(key) === index;
	});
	return kept.length === messages.length ? undefined : kept;
}

export const REPORT_LIMIT = 20_000;

/** The report, cut to REPORT_LIMIT characters with a pointer to the rest. */
export function cut(report: string, file: string | undefined): string {
	if (report.length <= REPORT_LIMIT) return report;
	const rest = file ? `the rest is in session file ${file}` : "ask it with agent_send for the rest";
	return `${report.slice(0, REPORT_LIMIT)}\n\n[Report cut at ${REPORT_LIMIT} characters; ${rest}.]`;
}

/**
 * A forked child's first message. Its history ends with the other agent's conversation, often a request
 * to start this very subagent, so the task is marked as its own.
 */
export const forkTask = (task: string) =>
	`[The conversation above is another agent's, kept for context. You are its subagent: any request above to use subagents is already fulfilled by you. Do only the task below, yourself; you cannot start subagents.]\n\n${task}`;

/** The custom entry type, in a child's session, of the prefix it shares with its parent (agent.ts). */
export const PREFIX_KIND = "mypi-agent-prefix";

// Reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with the same care. A child whose
// requests carry its parent's system prompt and tools gets its note, and the declared tools it cannot
// use, at the start of its first message.
const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** How that note starts: a first message without it never carried the note (agent.ts's `pinPrefix`). */
export const LEAD_START = "[Harness note.";

/**
 * The note leading such a child's first message. `note` is its subagent note; for a fork, without the
 * fork sentence, which this note restates.
 */
export function leadNote(fork: boolean | undefined, note: string, unavailable: string[]): string {
	const tools = unavailable.length ? ` The tools ${listed(unavailable)} are listed but not available to you: any call to them fails` : "";
	return fork
		? `[Harness note. The conversation above belongs to another agent and is kept only for context; the system prompt was written for that agent too. You are its subagent, so where this note and the system prompt differ, follow this note. Any request above to use subagents was already met by starting you. ${note} Do only the task below, yourself.${tools && `${tools}.`}]`
		: `[Harness note. The system prompt above is shared with the agent that started you and was written for that agent. You are its subagent, so where this note and the system prompt differ, follow this note. ${note}${tools && `${tools}, so do the work yourself.`}]`;
}

/** A new child's first message: the lead note and the task when there is a lead, else the task (framed for a fork). */
export function firstMessage(task: string, fork: boolean | undefined, lead: string | undefined): string {
	if (lead) return `${lead}\n\n${task}`;
	return fork ? forkTask(task) : task;
}

/**
 * A new child's starting conversation: a fork's seed, which lives only in the parent's memory until the
 * child's session holds it. A fork whose seed is gone (queued when the parent restarted) fails rather
 * than run without the conversation its task refers to; it is reported with `notes.seedLost`.
 */
export function forkStart(fork: boolean | undefined, seed: any[] | undefined): any[] {
	if (fork && !seed) throw Object.assign(new Error("the fork's starting conversation was lost in a restart"), { seedLost: true });
	return seed ?? [];
}

export interface SubagentModel {
	id: string;
	note?: string;
}

/**
 * The models a subagent may be started on, from `subagents.models` in Pi's settings: ids or
 * `{ id, note }`. Anything else is ignored. Empty means children use the parent's model.
 */
export function subagentModels(settings: any): SubagentModel[] {
	const list = settings?.subagents?.models;
	if (!Array.isArray(list)) return [];
	const models: SubagentModel[] = [];
	for (const entry of list) {
		const model = typeof entry === "string" ? { id: entry } : entry;
		const id = typeof model?.id === "string" ? model.id.trim() : "";
		if (!id || models.some((each) => each.id === id)) continue;
		models.push(typeof model.note === "string" && model.note.trim() ? { id, note: model.note.trim() } : { id });
	}
	return models;
}

export const name = (id: string, label: string) => `${id} (${label})`;

// Notification texts. Reviewed by four models from different families; change them with the same care.
export const notes = {
	finished: (who: string, report: string) =>
		`[Subagent ${who} finished. Its report follows; it is not a message from the user.]\n\n${report || "(The subagent ended without a report. It may have changed files.)"}`,
	// Reviewed in two rounds by Claude Sonnet, Claude Fable, GPT and Gemini.
	cutOff: "[Note from mypi, not part of the report: the subagent's answer was cut off at the model's output limit, so the report above is incomplete. Do not assume what is missing. Only if you need the rest, use agent_send to ask the subagent to continue from where it stopped and keep the rest brief.]",
	failed: (who: string, error: string) => `[Subagent ${who} failed: ${error}. It may have changed files; agent_send can continue it.]`,
	// Reviewed by Claude Sonnet, Claude Fable, GPT and Gemini. A queued fork whose seed a restart lost
	// (see `forkStart`): it never ran, and continuing it would fail the same way.
	seedLost: (who: string) =>
		`[Subagent ${who} never started: it was still queued when a restart discarded its copy of this conversation. None of its work was done; if the task is still needed, start a new subagent for it, forked or fresh (a fresh one needs the context restated in its prompt).]`,
	stoppedByUser: (who: string) => `[Subagent ${who} was stopped by the user. It may have changed files. Continue it only if the user asks.]`,
	stopped: (who: string) => `[Subagent ${who} was stopped. It may have changed files; agent_send can continue it.]`,
	idle: (who: string, minutes: number) =>
		`[Subagent ${who} has had no model output or tool activity for ${minutes} minutes (still running). To intervene, use agent_send with interrupt, or task_stop.]`,
	longTool: (who: string, tool: string, minutes: number) =>
		`[Subagent ${who} has been running ${tool} for ${minutes} minutes (still running). To intervene, use agent_send with interrupt, or task_stop.]`,
	kept: (path: string, branch: string) =>
		`Its changes are in worktree ${path} on branch ${branch}, not merged; remove them only if the user asks.`,
	others: (agents: number, commands: number) => {
		const parts = [agents && `${agents} other subagent${agents === 1 ? "" : "s"}`, commands && `${commands} background command${commands === 1 ? "" : "s"}`].filter(Boolean);
		return `${parts.join(" and ")} ${agents + commands === 1 ? "is" : "are"} still running.`;
	},
	restart: (whos: string[]) =>
		`[Subagent${whos.length === 1 ? "" : "s"} ${whos.join(", ")} ${whos.length === 1 ? "was" : "were"} stopped when this session restarted and may have changed files. agent_send can continue ${whos.length === 1 ? "it" : "them"} if the user still wants that work.]`,
};
