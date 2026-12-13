// What Claude Code and Codex tell their models about the session and Pi does not: today's date, and
// that the user interrupted the previous run. Claude Code puts the date in its system prompt and adds
// "[Request interrupted by user]"; Codex adds the date and time zone, and a <turn_aborted> note
// (openai/codex codex-rs/core/src/context/turn_aborted.rs). Pi drops a reply cut off by Esc from the
// model's context and says nothing.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** The custom message type of the interrupt note. */
export const INTERRUPTED_KIND = "mypi-interrupted";

// Not yet reviewed by other model families.
export const INTERRUPTED =
	"The user interrupted your previous turn on purpose. A reply cut off there was not kept, a tool call cut off may have partly run, and background commands and subagents keep running. Do not resume the interrupted work unless the user asks.";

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

	// Esc in the TUI is the user's interrupt. Elsewhere an abort is a host's or Pi's own (an RPC host,
	// a parent's agent_send interrupt, shutdown), like goal.ts's pause.
	pi.on("agent_settled", (event, ctx) => {
		if (!event.aborted || ctx.mode !== "tui") return;
		// Stored for the next request; it starts nothing.
		pi.sendMessage({ customType: INTERRUPTED_KIND, content: INTERRUPTED, display: false });
	});
}
