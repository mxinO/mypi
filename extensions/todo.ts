// A whole-list todo tool, the shape Codex (`update_plan`), Claude Code (`TodoWrite`) and DeepSeek
// Harness (`todo_write`) use: every call sends the complete list, so there are no item ids and the
// list cannot drift. Stateless: the latest list is the latest call in the conversation, and Pi's
// compaction summary keeps progress and next steps. All guidance is in the tool definition, so
// nothing is added to the system prompt. The wording was reviewed against those three harnesses
// by Claude, GPT and Gemini models; change it with the same care.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const STATUSES = ["pending", "in_progress", "completed"] as const;

// Items accept unknown keys (Claude models may add `activeForm`): rejecting them costs a retry
// and nothing here reads them.
const Params = Type.Object({
	todos: Type.Array(
		Type.Object({
			content: Type.String({ description: "A short imperative step, unique in the list." }),
			status: StringEnum(STATUSES),
		}),
		{ description: "The complete list, in order; each call replaces the previous one." },
	),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "todo_write",
		label: "Todos",
		description:
			"Plan work of three or more steps, or several tasks the user gives at once, and keep it on track; skip it for trivial work. Write the todos before you start, then update the list as steps finish or the plan changes. Normally one todo is in_progress; several only while work runs concurrently. Mark a todo completed only when it is fully done, not when it failed or is partial.",
		parameters: Params,

		async execute(_toolCallId, { todos }) {
			const seen = new Set<string>();
			for (const todo of todos) {
				const content = todo.content.trim();
				if (!content) throw new Error("A todo has empty content.");
				if (seen.has(content)) throw new Error(`Duplicate todo: ${JSON.stringify(content)}.`);
				seen.add(content);
			}
			const count = (status: (typeof STATUSES)[number]) => todos.filter((todo) => todo.status === status).length;
			const list = todos.map(({ content, status }) => ({ content: content.trim(), status }));
			return {
				content: [{ type: "text", text: `Updated todo list: ${count("pending")} pending, ${count("in_progress")} in progress, ${count("completed")} completed.` }],
				details: { todos: list },
			};
		},
	});
}
