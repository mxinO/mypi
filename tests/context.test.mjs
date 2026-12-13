// extensions/context.ts: the date section, and the note an Esc leaves for the next request.
import assert from "node:assert/strict";
import { test } from "node:test";
import context, { dateText, INTERRUPTED, INTERRUPTED_KIND } from "../extensions/context.ts";

/** Loads the extension into a stub Pi and returns its handlers and the messages it sent. */
function load() {
	const handlers = {};
	const sent = [];
	context({ on: (name, handler) => (handlers[name] = handler), sendMessage: (message, options) => sent.push({ message, options }) });
	return { handlers, sent };
}

test("the date is the local day, its weekday and the time zone", () => {
	const at = new Date("2026-12-13T23:30:00Z");
	assert.equal(dateText(at, "UTC"), "Today is Sunday, 2026-12-13 (time zone UTC).");
	assert.equal(dateText(at, "Asia/Shanghai"), "Today is Monday, 2026-12-14 (time zone Asia/Shanghai).");
	assert.equal(dateText(at, "America/Los_Angeles"), "Today is Sunday, 2026-12-13 (time zone America/Los_Angeles).");
});

test("each run sets the date section", () => {
	const { handlers } = load();
	const event = { systemPromptOptions: { sections: {} } };
	handlers.before_agent_start(event);
	assert.equal(event.systemPromptOptions.sections.date, dateText());
});

test("Esc in the TUI leaves a hidden note for the next request, and starts no run", () => {
	const { handlers, sent } = load();
	handlers.agent_settled({ aborted: true }, { mode: "tui" });
	assert.deepEqual(sent, [{ message: { customType: INTERRUPTED_KIND, content: INTERRUPTED, display: false }, options: undefined }]);
});

test("no note for a run that ended normally, or for an abort outside the TUI", () => {
	const { handlers, sent } = load();
	handlers.agent_settled({ aborted: false }, { mode: "tui" });
	for (const mode of ["rpc", "print", "json", undefined]) handlers.agent_settled({ aborted: true }, { mode });
	assert.deepEqual(sent, []);
});
