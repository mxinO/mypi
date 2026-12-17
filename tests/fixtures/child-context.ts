// Test-only extension for a subagent child (the session without the `agent` tool), by
// $MYPI_CHILD_CONTEXT: "collapse" turns `read` off after the first turn and from then on has a
// `context` handler return a changed conversation, so Pi folds the system messages into one; "filter"
// has a `context_with_system` handler drop `web_fetch` from the declarations; "narrow" turns
// `web_fetch` off as each run starts; "edit" cuts the harness note from the first message after the
// first turn (a context edit); "old-entry" saves, after the first run, the prefix entry in the shape
// mypi v0.5.0 wrote; "date" sets the date section to another day. Loaded with -e, which children
// inherit.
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
	if (mode === "narrow") {
		pi.on("before_agent_start", () => {
			if (child()) pi.setActiveTools(pi.getActiveTools().filter((tool) => tool !== "web_fetch"));
		});
	}
	if (mode === "edit") {
		let edited = false;
		pi.on("turn_end", (_event, ctx) => {
			if (!child() || edited) return undefined;
			edited = true;
			const first = (ctx.sessionManager.getBranch() as any[]).find((entry) => entry.type === "message" && entry.message.role === "user");
			const text = JSON.stringify(first?.message.content ?? "");
			const task = /CHILD-[A-Z]+: [^"\\]*/.exec(text)?.[0] ?? "the task";
			return { entries: [{ type: "context_edit" as const, targetId: first.id, replacement: { content: task } }] };
		});
	}
	if (mode === "old-entry") {
		let saved = false;
		pi.on("agent_end", (_event, ctx) => {
			if (!child() || saved) return;
			saved = true;
			const entry = (ctx.sessionManager.getEntries() as any[]).findLast((each) => each.type === "custom" && each.customType === "mypi-agent-prefix");
			if (!entry?.data?.marker) return;
			const { T0, marker, replacement } = entry.data;
			pi.appendEntry("mypi-agent-prefix", { T0, marker, replacement });
		});
	}
	if (mode === "date") {
		pi.on("before_agent_start", (event) => {
			if (child()) event.systemPromptOptions.sections.date = "Today is Monday, 2001-01-01 (time zone UTC).";
		});
	}
	if (mode === "filter") {
		pi.on("context_with_system", (event) => {
			if (!child()) return undefined;
			const drop = (tools?: any[]) => tools?.filter((tool) => tool.name !== "web_fetch");
			return { messages: event.messages.map((message: any) => (message.role === "system" && message.toolsAdded ? { ...message, toolsAdded: drop(message.toolsAdded) } : message)) };
		});
	}
}
