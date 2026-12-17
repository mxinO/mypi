// Test-only extension for a subagent child (the session without the `agent` tool), by
// $MYPI_CHILD_CONTEXT: "collapse" turns `read` off after the first turn and from then on has a
// `context` handler return a changed conversation, so Pi folds the system messages into one; "filter"
// has a `context_with_system` handler drop `web_fetch` from the declarations. Loaded with -e, which
// children inherit.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const child = () => !pi.getActiveTools().includes("agent");
	const mode = process.env.MYPI_CHILD_CONTEXT;
	if (mode === "collapse") {
		let turned = false;
		pi.on("turn_end", () => {
			if (!child() || turned) return;
			turned = true;
			pi.setActiveTools(pi.getActiveTools().filter((tool) => tool !== "read"));
		});
		// After the first turn, the same messages, the last one a copy: a changed list to Pi.
		pi.on("context", (event) => (child() && turned ? { messages: [...event.messages.slice(0, -1), { ...event.messages.at(-1) }] as any } : undefined));
	}
	if (mode === "filter") {
		pi.on("context_with_system", (event) => {
			if (!child()) return undefined;
			const drop = (tools?: any[]) => tools?.filter((tool) => tool.name !== "web_fetch");
			return { messages: event.messages.map((message: any) => (message.role === "system" && message.toolsAdded ? { ...message, toolsAdded: drop(message.toolsAdded) } : message)) };
		});
	}
}
