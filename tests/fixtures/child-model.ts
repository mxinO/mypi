// Test-only extension: switches a subagent child (the session without the `agent` tool) to the model
// fake/other as its run starts, as a routing extension might. Loaded with -e, which children inherit.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (_event, ctx) => {
		if (pi.getActiveTools().includes("agent")) return;
		const other = ctx.modelRegistry.find("fake", "other");
		if (other && ctx.model?.id !== "other") await pi.setModel(other);
	});
}
