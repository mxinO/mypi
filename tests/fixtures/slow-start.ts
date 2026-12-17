// Test-only extension: holds a prompt containing SLOW-START in Pi's input handlers for three
// seconds, so a stop can arrive before the run starts; $MYPI_SLOW_MARK is created when the hold
// begins. Loaded with -e, which subagent children inherit.
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("input", async (event) => {
		if (!event.text.includes("SLOW-START")) return { action: "continue" as const };
		if (process.env.MYPI_SLOW_MARK) writeFileSync(process.env.MYPI_SLOW_MARK, "");
		await new Promise((done) => setTimeout(done, 3_000));
		return { action: "continue" as const };
	});
}
