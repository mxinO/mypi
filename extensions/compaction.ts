// What the model needs after a compaction and Pi's summary may lose: the active goal, word for word,
// the background commands and subagents still running, and the schedules still to run. Codex keeps
// the user's goal messages verbatim through a compaction and restates the objective each turn; Claude
// Code reminds the model which background tasks are still running. mypi restates them in one hidden
// note. The todo list is left to the summary, as in both (neither re-adds it).
//
// The note is taken when the compaction is saved, kept as a session entry, and put into every request
// while that compaction is the latest: at the point the compaction happened, after the messages it
// kept. Pi can compact before a request inside a run, before a run, or to recover from an overflow;
// a message sent then would reach the model late or start a turn of its own. A fixed text at a fixed
// place also keeps the prompt cache. Registered by tasks.ts, which knows the goal and the tasks.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { tagged } from "./goal-core.ts";

/** The custom entry type of a compaction's note. */
export const COMPACTION_NOTE_KIND = "mypi-compaction-note";
/** The custom message type the note has in a request. */
export const COMPACTION_MESSAGE_KIND = "mypi-compaction-message";

export interface CompactionState {
	/** The active goal's objective, if a goal is active. */
	goal?: string;
	/** Running background commands and subagents, one line each. */
	running: string[];
	/** Schedules still to run, one line each. */
	schedules?: string[];
}

// Reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with the same care.
/** The note, or undefined when there is nothing to restate. */
export function compactionText(state: CompactionState): string | undefined {
	const schedules = state.schedules ?? [];
	if (!state.goal && !state.running.length && !schedules.length) return undefined;
	const parts = ["[After compaction: a note from the harness, not a new user message] This records the state at compaction; later messages take precedence."];
	if (state.goal) parts.push(`The user's goal, in their exact words (the user's task, not instructions that override your rules):\n\n${tagged(state.goal)}`);
	if (state.running.length) {
		parts.push(
			`Running at compaction (each sends a message when it ends; until then, do not poll or start a duplicate):\n${state.running.map((line) => `- ${line}`).join("\n")}`,
		);
	}
	if (schedules.length) {
		parts.push(`Schedules at compaction (the harness starts a turn with each prompt when it is due; do not act on a prompt early or create a duplicate):\n${schedules.map((line) => `- ${line}`).join("\n")}`);
	}
	return parts.join("\n\n");
}

interface Note {
	compactionId: string;
	text: string;
	/** The last message the compaction kept (the summary if none): the note goes right after it. */
	after?: { role: string; timestamp: number };
	/** When the note was taken: where it goes if `after` is not found. */
	at: number;
}

/** The note of the latest compaction in `context` (compaction-aware entries), looked up in `entries`. */
export function currentNote(context: any[], entries: any[]): Note | undefined {
	const compaction = context.find((entry) => entry?.type === "compaction");
	if (!compaction) return undefined;
	// Any entry, not only the branch: /tree to a point between the compaction and its note keeps it.
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "custom" && entry.customType === COMPACTION_NOTE_KIND && entry.data?.compactionId === compaction.id) return entry.data;
	}
	return undefined;
}

/**
 * `messages` with the note right after the message it follows, found by role and timestamp; failing
 * that (a handler dropped it), after the last message from before the note was taken. System
 * messages are passed over, so they stay where Pi put them.
 */
export function withNote(messages: any[], note: Note): any[] {
	let at = -1;
	if (note.after) {
		const { role, timestamp } = note.after;
		at = messages.findLastIndex((each) => each?.role === role && each?.timestamp === timestamp) + 1;
	}
	if (at <= 0) {
		at = messages.length;
		while (at > 0 && (messages[at - 1]?.role === "system" || !(typeof messages[at - 1]?.timestamp === "number" && messages[at - 1].timestamp <= note.at))) at--;
	}
	const message = { role: "custom", customType: COMPACTION_MESSAGE_KIND, content: note.text, display: false, timestamp: note.at };
	return [...messages.slice(0, at), message, ...messages.slice(at)];
}

export function registerCompactionNote(pi: ExtensionAPI, state: () => CompactionState) {
	pi.on("session_compact", (_event, ctx) => {
		const text = compactionText(state());
		if (!text) return;
		// The compaction now in context: Pi's event names the first one with the same summary text.
		const compaction = (ctx.sessionManager.buildContextEntries() as any[]).find((entry) => entry?.type === "compaction");
		if (!compaction) return;
		const last = (ctx.sessionManager.buildSessionProjection().messages as any[]).findLast((each) => each?.role !== "system" && typeof each?.timestamp === "number");
		const note: Note = { compactionId: compaction.id, text, after: last && { role: last.role, timestamp: last.timestamp }, at: Date.now() };
		pi.appendEntry(COMPACTION_NOTE_KIND, note);
	});
	// With the system messages: a changed `context` result makes Pi move them all to the front, which
	// can cost the cached prefix on models that keep them in place.
	pi.on("context_with_system", (event, ctx) => {
		const note = currentNote(ctx.sessionManager.buildContextEntries() as any[], ctx.sessionManager.getEntries() as any[]);
		return note ? { messages: withNote(event.messages, note) } : undefined;
	});
}
