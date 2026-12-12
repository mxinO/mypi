// Hides tools a bundled plugin registers but mypi does not want in front of the model, for plugins
// with no configuration switch for them. Listed last in the package manifest so it runs after the
// plugins' own tool selection. Hidden tools are dropped from both the tool declarations and the
// system prompt, in parent sessions and subagent children alike.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HIDDEN_TOOLS = new Set([
	// pi-subagents: the child-to-parent channel (off via intercomBridge.mode) has no use without it.
	"contact_supervisor",
	"subagent_supervisor",
	// pi-subagents: subagents run in the foreground (asyncByDefault: false), and background
	// tasks notify on completion, so nothing needs to wait.
	"bg_wait",
]);

export default function (pi: ExtensionAPI) {
	const visible = (names: Iterable<string>) => [...names].filter((name) => !HIDDEN_TOOLS.has(name));

	pi.on("session_start", () => {
		const active = pi.getActiveTools();
		const kept = visible(active);
		if (kept.length !== active.length) pi.setActiveTools(kept);
	});

	pi.on("before_agent_start", (event) => {
		// A resumed or reloaded session restores its recorded tools; drop the hidden ones again.
		const selected = event.systemPromptOptions.selectedTools;
		for (let index = selected.length - 1; index >= 0; index--) {
			if (HIDDEN_TOOLS.has(selected[index])) selected.splice(index, 1);
		}
	});
}
