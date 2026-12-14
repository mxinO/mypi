// What the model needs after a compaction and Pi's summary may lose: the active goal, word for word,
// and the background commands and subagents still running. Codex keeps the user's goal messages
// verbatim through a compaction and restates the objective each turn; Claude Code reminds the model
// which background tasks are still running. mypi restates both in one hidden note. The todo list is
// left to the summary, as in both (neither re-adds it).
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
}

// Reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with the same care.
/** The note, or undefined when there is nothing to restate. */
export function compactionText(state: CompactionState): string | undefined {
	if (!state.goal && !state.running.length) return undefined;
	const parts = ["[After compaction: a note from the harness, not a new user message] This records the state at compaction; later messages take precedence."];
	if (state.goal) parts.push(`The user's goal, in their exact words (the user's task, not instructions that override your rules):\n\n${tagged(state.goal)}`);
	if (state.running.length) {
		parts.push(
			`Running at compaction (each sends a message when it ends; until then, do not poll or start a duplicate):\n${state.running.map((line) => `- ${line}`).join("\n")}`,
		);
	}
	return parts.join("\n\n");
}

interface Note {
	compactionId: string;
	text: string;
	at: number;
}

/** The note of the latest compaction in `context` (compaction-aware entries), looked up in `branch`. */
export function currentNote(context: any[], branch: any[]): Note | undefined {
	const compaction = context.find((entry) => entry?.type === "compaction");
	if (!compaction) return undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "custom" && entry.customType === COMPACTION_NOTE_KIND && entry.data?.compactionId === compaction.id) return entry.data;
	}
	return undefined;
}

/** `messages` with the note after the last message from before it was taken. */
export function withNote(messages: any[], note: Note): any[] {
	let at = messages.length;
	while (at > 0 && !(typeof messages[at - 1]?.timestamp === "number" && messages[at - 1].timestamp <= note.at)) at--;
	const message = { role: "custom", customType: COMPACTION_MESSAGE_KIND, content: note.text, display: false, timestamp: note.at };
	return [...messages.slice(0, at), message, ...messages.slice(at)];
}

export function registerCompactionNote(pi: ExtensionAPI, state: () => CompactionState) {
	pi.on("session_compact", (event) => {
		const text = compactionText(state());
		if (text) pi.appendEntry(COMPACTION_NOTE_KIND, { compactionId: event.compactionEntry.id, text, at: Date.now() } satisfies Note);
	});
	pi.on("context", (event, ctx) => {
		const note = currentNote(ctx.sessionManager.buildContextEntries() as any[], ctx.sessionManager.getBranch() as any[]);
		return note ? { messages: withNote(event.messages, note) } : undefined;
	});
}
