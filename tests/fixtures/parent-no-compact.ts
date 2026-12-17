// Test-only extension: cancels every compaction in the session that has the `agent` tool, so a fork
// can start from a conversation over the compaction threshold. Loaded with -e, which subagent children
// inherit; they compact as usual.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("session_before_compact", () => (pi.getActiveTools().includes("agent") ? { cancel: true } : undefined));
}
