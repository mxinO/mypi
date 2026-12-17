// Test-only extension: registers an MCP-named tool, which a `--tools` allowlist without MCP names
// keeps registered, and /drop-tool <name>, which turns a tool off in the session that runs it.
// Loaded with -e, which subagent children inherit.
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "mcp__fake__ping",
		label: "Ping",
		description: "Answers pong.",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text" as const, text: "pong" }], details: {} };
		},
	});
	pi.registerCommand("drop-tool", {
		description: "Turns a tool off",
		handler: async (args) => {
			pi.setActiveTools(pi.getActiveTools().filter((tool) => tool !== args.trim()));
		},
	});
}
