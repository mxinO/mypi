// Test-only extension: in the session that has the `agent` tool, sets the date section to another day,
// as a session started yesterday keeps it. Loaded with -e after mypi, which children inherit; they are
// left alone.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		if (pi.getActiveTools().includes("agent")) event.systemPromptOptions.sections.date = "Today is Monday, 2001-01-01 (time zone UTC).";
	});
}
