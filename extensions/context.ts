// What Claude Code and Codex tell their models about the session and Pi does not: today's date, and
// that the user interrupted the previous run. Claude Code puts the date in its system prompt and adds
// "[Request interrupted by user]"; Codex adds the date and time zone, and a <turn_aborted> note
// (openai/codex codex-rs/core/src/context/turn_aborted.rs). Pi drops a reply cut off by Esc from the
// model's context and says nothing.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PREFIX_KIND } from "./agent-helpers.ts";

/** The custom message type of the interrupt note. */
export const INTERRUPTED_KIND = "mypi-interrupted";

// Reviewed in three rounds by Claude Sonnet, Claude Fable, GPT and Gemini; change it with the same care.
export const INTERRUPTED =
	"The user interrupted your previous turn on purpose. A reply cut off there is missing from this conversation, a tool call cut off may have partly run, and background commands or subagents may still be running. Follow the user's next message: it may stop, redirect or continue that work. Before retrying an interrupted action, check what it already did.";

/** Today's date in the local time zone, as the system prompt's `date` section says it. */
export function dateText(now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
	const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
	const weekday = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long" }).format(now);
	return `Today is ${weekday}, ${day} (time zone ${timeZone}).`;
}

/** The custom message type of the note that the day changed. */
export const DATE_KIND = "mypi-date";

export default function (pi: ExtensionAPI) {
	// The date a session's prompt shows is the one of its first run, and stays: Pi rebuilds the
	// leading prompt when a section changes (for models that take no system message mid-conversation,
	// the default), which misses the prompt cache for the whole conversation. A new day is told in a
	// hidden message after the conversation instead, as Claude Code and Codex do. A subagent sharing its
	// parent's prompt (agent.ts) shows the parent's date, saved in its prefix entry, and is told today's
	// the same way; a day its conversation already told (a fork's copied history) is not told again.
	let shown: string | undefined;
	let told: string | undefined;
	pi.on("before_agent_start", (event, ctx) => {
		const today = dateText();
		if (shown === undefined) {
			const prefix = (ctx.sessionManager.getEntries() as any[]).findLast((entry) => entry.type === "custom" && entry.customType === PREFIX_KIND);
			shown = typeof prefix?.data?.date === "string" ? (prefix.data.date as string) : today;
			const last = (ctx.sessionManager.buildSessionProjection().messages as any[]).findLast((message) => message.role === "custom" && message.customType === DATE_KIND);
			if (typeof last?.content === "string") told = last.content;
		}
		event.systemPromptOptions.sections.date = shown!;
		if (today === shown || today === told) return;
		told = today;
		return { message: { customType: DATE_KIND, content: today, display: false } };
	});

	// An abort in the TUI is the user's (Esc, or a command such as /compact or /new during a run).
	// Elsewhere it is a host's or a parent's (an RPC host, agent_send's interrupt), as for goal.ts's pause.
	pi.on("agent_settled", (event, ctx) => {
		if (!event.aborted || ctx.mode !== "tui") return;
		// Stored for the next request; it starts nothing.
		pi.sendMessage({ customType: INTERRUPTED_KIND, content: INTERRUPTED, display: false });
	});
}
