// Default environment switches for bundled plugins whose only configuration is environment variables.
// Listed first in the package manifest so the defaults exist before those plugins activate. A value
// the user already set wins.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULTS: Record<string, string> = {
	// pi-background-tasks: background shell processes only; no delegate, Fusion, attested runs or
	// Anthropic attribution provider.
	PI_BG_FEATURES: "process",
	// pi-background-tasks: do not wrap shell commands that launch `pi`, and no npm update checks.
	PI_BG_DISABLE_PI_TELEMETRY: "1",
	PI_BG_DISABLE_UPDATE_CHECK: "1",
};

for (const [name, value] of Object.entries(DEFAULTS)) {
	if (process.env[name] === undefined) process.env[name] = value;
}

export default function (_pi: ExtensionAPI) {}
