// Test-only extension: writes the first provider request payload and each tool's source to
// $MYPI_CAPTURE_OUT. Load it last so it sees every other extension's changes.
import { existsSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event) => {
		const out = process.env.MYPI_CAPTURE_OUT;
		if (!out || existsSync(out)) return;
		const sources = Object.fromEntries(pi.getAllTools().map((tool) => [tool.name, tool.sourceInfo?.path ?? ""]));
		writeFileSync(out, JSON.stringify({ payload: event.payload, sources }, null, 2));
	});
}
