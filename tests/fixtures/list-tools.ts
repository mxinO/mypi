// Test-only extension: writes the loaded tools and commands (and the `agent` and `bash` definitions) to
// $MYPI_PROBE_OUT once the session starts. Load it after mypi, so it sees mypi's session_start changes.
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", () => {
		const out = process.env.MYPI_PROBE_OUT;
		if (!out) return;
		const tools = pi.getAllTools().map((tool) => tool.name).sort();
		const active = [...pi.getActiveTools()].sort();
		const commands = pi.getCommands().map((command) => command.name).sort();
		const agent = pi.getAllTools().find((tool) => tool.name === "agent")?.parameters;
		const bash = pi.getAllTools().find((tool) => tool.name === "bash");
		writeFileSync(out, JSON.stringify({ tools, active, commands, agent, bash: { description: bash?.description, parameters: bash?.parameters } }, null, 2));
	});
}
