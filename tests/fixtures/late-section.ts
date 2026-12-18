// Test-only extension: adds an addendum section, which Pi's prompt builder puts before sections the
// transcript already has (model, cwd): in the session that has the `agent` tool from its second run,
// in a subagent child from its first. Loaded with -e, which children inherit.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	let runs = 0;
	pi.on("before_agent_start", (event) => {
		if (pi.getActiveTools().includes("agent") && ++runs < 2) return;
		event.systemPromptOptions.appendSystemPrompt = "LATE ADDENDUM";
	});
}
