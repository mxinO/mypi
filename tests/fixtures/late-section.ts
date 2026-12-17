// Test-only extension: from the second run of the session that has the `agent` tool, adds an addendum
// section, which Pi's prompt builder puts before sections the transcript already has (model, cwd).
// Loaded with -e, which subagent children inherit; they are left alone.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	let runs = 0;
	pi.on("before_agent_start", (event) => {
		if (!pi.getActiveTools().includes("agent") || ++runs < 2) return;
		event.systemPromptOptions.appendSystemPrompt = "LATE ADDENDUM";
	});
}
