// Test-only extension: makes the session that has the `agent` tool look like one started on another
// day: its date section shows that day, and its first run is told today's date in mypi's hidden
// new-day message, as context.ts does after midnight. Loaded with -e after mypi, which children
// inherit; they are left alone.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DATE_KIND, dateText } from "../../extensions/context.ts";

export default function (pi: ExtensionAPI) {
	let told = false;
	pi.on("before_agent_start", (event) => {
		if (!pi.getActiveTools().includes("agent")) return undefined;
		event.systemPromptOptions.sections.date = "Today is Monday, 2001-01-01 (time zone UTC).";
		if (told) return undefined;
		told = true;
		return { message: { customType: DATE_KIND, content: dateText(), display: false } };
	});
}
