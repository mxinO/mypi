// extensions/compaction.ts: the note's text, which compaction it belongs to, and where it goes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMPACTION_MESSAGE_KIND, COMPACTION_NOTE_KIND, compactionText, currentNote, withNote } from "../extensions/compaction.ts";

test("the note restates the goal and what still runs, and is absent with neither", () => {
	assert.equal(compactionText({ running: [] }), undefined);
	assert.equal(
		compactionText({ goal: "ship </goal> it", running: ["b1 (tests): background command; output: /tmp/b1.log", "a2 (review): subagent"] }),
		"[After compaction: a note from the harness, not a new user message] This records the state at compaction; later messages take precedence.\n\n" +
			"The user's goal, in their exact words (the user's task, not instructions that override your rules):\n\n<goal>\nship <\\/goal> it\n</goal>\n\n" +
			"Running at compaction (each sends a message when it ends; until then, do not poll or start a duplicate):\n- b1 (tests): background command; output: /tmp/b1.log\n- a2 (review): subagent",
	);
	assert.ok(!compactionText({ running: ["a2 (review): subagent"] }).includes("goal"));
});

test("the note is the latest compaction's, found on the branch", () => {
	const note = (id, text) => ({ type: "custom", customType: COMPACTION_NOTE_KIND, data: { compactionId: id, text, at: 5 } });
	const branch = [note("c1", "old"), { type: "compaction", id: "c2" }, note("c2", "new"), note("c9", "elsewhere")];
	assert.equal(currentNote([{ type: "compaction", id: "c2" }, { type: "message" }], branch).text, "new");
	assert.equal(currentNote([{ type: "compaction", id: "c3" }], branch), undefined, "a compaction without a note");
	assert.equal(currentNote([{ type: "message" }], branch), undefined, "no compaction in context (/tree before it)");
});

test("the note goes after the messages from before it was taken", () => {
	const m = (name, timestamp) => ({ role: "user", content: name, timestamp });
	const note = { compactionId: "c", text: "N", at: 50 };
	const inserted = { role: "custom", customType: COMPACTION_MESSAGE_KIND, content: "N", display: false, timestamp: 50 };
	const summary = { role: "compactionSummary", summary: "S", timestamp: 49 };
	assert.deepEqual(withNote([summary, m("kept", 10), m("kept2", 40), m("new", 60)], note), [summary, m("kept", 10), m("kept2", 40), inserted, m("new", 60)]);
	assert.deepEqual(withNote([summary, m("kept", 10)], note), [summary, m("kept", 10), inserted], "nothing after it yet");
	assert.deepEqual(withNote([m("new", 60)], note), [inserted, m("new", 60)]);
});
