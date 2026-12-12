// Test-only extension: writes the system prompt of the first agent start to $MYPI_PROMPT_OUT.
// Load it after mypi so it sees mypi's changes.
import { existsSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event) => {
		const out = process.env.MYPI_PROMPT_OUT;
		if (out && !existsSync(out)) writeFileSync(out, event.systemPrompt);
	});
}
