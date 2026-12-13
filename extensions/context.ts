// What Claude Code and Codex tell their models about the session and Pi does not: today's date, and
// that the user interrupted the previous run. Claude Code puts the date in its system prompt and adds
// "[Request interrupted by user]"; Codex adds the date and time zone, and a <turn_aborted> note
// (openai/codex codex-rs/core/src/context/turn_aborted.rs). Pi drops a reply cut off by Esc from the
// model's context and says nothing.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

export default function (pi: ExtensionAPI) {
	// A section, not a rule: Pi sends a changed section as a small patch, so a new day costs one
	// system message rather than a cache miss of the whole prompt.
	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.sections.date = dateText();
	});

	// An abort in the TUI is the user's (Esc, or a command such as /compact or /new during a run).
	// Elsewhere it is a host's or a parent's (an RPC host, agent_send's interrupt), as for goal.ts's pause.
	pi.on("agent_settled", (event, ctx) => {
		if (!event.aborted || ctx.mode !== "tui") return;
		// Stored for the next request; it starts nothing.
		pi.sendMessage({ customType: INTERRUPTED_KIND, content: INTERRUPTED, display: false });
	});
}
