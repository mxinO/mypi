// Test-only extension: writes the loaded tools and commands to $MYPI_PROBE_OUT once the session starts.
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", () => {
		const out = process.env.MYPI_PROBE_OUT;
		if (!out) return;
		const tools = pi.getAllTools().map((tool) => tool.name).sort();
		const active = [...pi.getActiveTools()].sort();
		const commands = pi.getCommands().map((command) => command.name).sort();
		writeFileSync(out, JSON.stringify({ tools, active, commands }, null, 2));
	});
}
