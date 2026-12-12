// Trims what bundled plugins put in front of the model when the plugin has no switch for it in
// Pi's own config: hides unwanted tools and replaces over-long tool guidance. Listed last in the
// package manifest so it runs after the plugins' own tool selection. Applies to parent sessions
// and subagent children alike.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HIDDEN_TOOLS = new Set([
	// pi-subagents: the child-to-parent channel (off via intercomBridge.mode) has no use without it.
	"contact_supervisor",
	"subagent_supervisor",
	// pi-subagents: subagents run in the foreground (asyncByDefault: false), and background
	// tasks notify on completion, so nothing needs to wait.
	"bg_wait",
]);

// Replacement system-prompt text for a tool, keyed by tool name. The tool's own description and
// parameter schema are untouched; only the summary line and guideline bullets change.
const GUIDANCE: Record<string, { snippet: string; guidelines: string[] }> = {
	// @juicesharp/rpiv-todo ships nine bullets that mostly restate its parameter schema; these two
	// keep the behavior Claude Code and Codex ask of their plan tools.
	todo: {
		snippet: "Track multi-step work in a short todo list.",
		guidelines: [
			"Use `todo` for work with three or more steps or when the user gives a list of tasks; skip it for trivial or conversational requests.",
			"Keep exactly one task in_progress; mark it completed as soon as it is fully done, never while tests fail or work is partial.",
		],
	},
};

export default function (pi: ExtensionAPI) {
	const visible = (names: Iterable<string>) => [...names].filter((name) => !HIDDEN_TOOLS.has(name));

	pi.on("session_start", () => {
		const active = pi.getActiveTools();
		const kept = visible(active);
		if (kept.length !== active.length) pi.setActiveTools(kept);
	});

	pi.on("before_agent_start", (event) => {
		const options = event.systemPromptOptions;
		// A resumed or reloaded session restores its recorded tools; drop the hidden ones again.
		const selected = options.selectedTools;
		for (let index = selected.length - 1; index >= 0; index--) {
			if (HIDDEN_TOOLS.has(selected[index])) selected.splice(index, 1);
		}
		// Only rewrite guidance a plugin actually contributed, so a renamed tool is left alone.
		for (const [tool, { snippet, guidelines }] of Object.entries(GUIDANCE)) {
			if (options.toolSnippets?.[tool] !== undefined) options.toolSnippets[tool] = snippet;
			if (options.toolGuidelines?.[tool] !== undefined) options.toolGuidelines[tool] = [...guidelines];
		}
	});
}
