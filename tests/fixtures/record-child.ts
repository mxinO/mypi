// Test-only extension: appends each subagent child's system prompt and tool results to
// $MYPI_RECORD_OUT as JSON lines. Loaded with -e, which children inherit; a child is the session
// without the `agent` tool.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	// Each session loads this extension anew, so this names one child.
	const child = Math.random().toString(36).slice(2);
	const record = (entry: object) => {
		const out = process.env.MYPI_RECORD_OUT;
		if (pi.getActiveTools().includes("agent")) return;
		if (out) appendFileSync(out, JSON.stringify({ child, at: Date.now(), ...entry }) + "\n");
	};
	pi.on("session_start", () => {
		const bash = pi.getAllTools().find((tool) => tool.name === "bash");
		record({
			type: "bash",
			params: Object.keys((bash?.parameters as any)?.properties ?? {}),
			tools: pi.getAllTools().map((tool) => tool.name),
			commands: pi.getCommands().map((command) => command.name),
		});
	});
	// At agent_start, after every extension has changed the prompt.
	pi.on("agent_start", (_event, ctx) => record({ type: "prompt", systemPrompt: ctx.getSystemPrompt(), model: ctx.model && `${ctx.model.provider}/${ctx.model.id}` }));
	pi.on("agent_end", () => record({ type: "end" }));
	// tool_execution_* rather than tool_result: a call blocked by a tool_call handler has no tool_result.
	const args = new Map<string, any>();
	pi.on("tool_execution_start", (event) => void args.set(event.toolCallId, event.args));
	pi.on("tool_execution_end", (event) => {
		const text = (event.result?.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
		record({ type: "tool", toolName: event.toolName, input: args.get(event.toolCallId) ?? {}, isError: event.isError, text });
	});
}
