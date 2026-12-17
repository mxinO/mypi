// Test-only extension: holds a subagent child's (no `agent` tool) first session start for three
// seconds, so a stop can arrive while the parent is still opening it; $MYPI_SLOW_MARK is created when
// the hold begins, and a later start is not held. Loaded with -e, which children inherit.
import { existsSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		const mark = process.env.MYPI_SLOW_MARK;
		if (!mark || existsSync(mark) || pi.getActiveTools().includes("agent")) return;
		writeFileSync(mark, "");
		await new Promise((done) => setTimeout(done, 3_000));
	});
}
