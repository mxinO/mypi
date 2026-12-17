// The terminal side of `tty` commands (extensions/tty-core.ts): the line cleaner keeps the log readable,
// results show only unread output without the echo of typed text, waits end as documented, and the
// guard sees commands typed across sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { controlsOf, echoOf, guardSend, keysOf, lastOf, LineCleaner, QUIET_MS, RESULT_CHARS, Term } from "../extensions/tty-core.ts";

/** Runs chunks through a cleaner; `null` flushes. Returns the log. */
function clean(...chunks) {
	const cleaner = new LineCleaner();
	let log = "";
	for (const chunk of chunks) log += chunk === null ? cleaner.flush() : cleaner.push(chunk);
	return log;
}

test("a carriage return overwrites the line, and the line is written whole when it ends", () => {
	assert.equal(clean("progress 10%\rprogress 55%\rprogress 100%\r\n"), "progress 100%\n");
	// \r\n is how a terminal ends every line; split across chunks it is the same.
	assert.equal(clean("one\r", "\ntwo\r\n"), "one\ntwo\n");
	// A shorter redraw without erase keeps the longer line's end, as a screen would.
	assert.equal(clean("abcdef\rxy\n"), "xycdef\n");
});

test("erase to end of line, column moves and clear line", () => {
	assert.equal(clean("Downloading 100%\r50%\x1b[K\n"), "50%\n");
	assert.equal(clean("? Pick one\x1b[2K\x1b[1G> second\n"), "> second\n");
	assert.equal(clean("abc\x1b[2Gx\n"), "axc\n");
	// A git-style progress redraw padded with spaces leaves one line, without the padding.
	assert.equal(clean("Receiving objects:  45% (45/100)   \rReceiving objects: 100% (100/100), done.\n"), "Receiving objects: 100% (100/100), done.\n");
});

test("backspace works on code points, and other escapes and controls are removed", () => {
	assert.equal(clean("héllo😀\b\b!!\n"), "héll!!\n");
	assert.equal(clean("a\b \bb\n"), "b\n");
	assert.equal(clean("\x1b[1;31mred\x1b[0m \x1b]0;title\x07ok\x1b(B\x07\n"), "red ok\n");
});

test("a cursor moved far right costs no more than a full line", () => {
	// A column is not trusted: ESC[999999999G used to pad the line out to it and freeze the process.
	const started = Date.now();
	const log = clean("a\x1b[999999999Gb\n", "x\x1b[999999C\x1b[999999Cy\n", `${" ".repeat(200_000)}z\n`);
	assert.ok(Date.now() - started < 2000, `${Date.now() - started}ms`);
	const lines = log.split("\n");
	assert.ok(lines.every((line) => line.length <= 4097), "no line grows past the limit");
	assert.match(log, /^a +b\n/);
});

test("escape sequences split across chunks are removed", () => {
	assert.equal(clean("a\x1b", "[31mb\x1b[", "0m\x1b]0;ti", "tle\x1b", "\\c\n"), "abc\n");
});

test("a prompt is flushed without a newline, then continued; a changed flushed line is written again", () => {
	assert.equal(clean("Name? ", null, "bob\r\n"), "Name? bob\n");
	assert.equal(clean("Name? ", null, null), "Name? ");
	// A redraw of the same text is not a change.
	assert.equal(clean("Name? ", null, "\rName? bob\n"), "Name? bob\n");
	// A progress bar flushed mid-way, then redrawn: the last state follows on its own line.
	assert.equal(clean("45%", null, "\r100%\n"), "45%\n100%\n");
	assert.equal(clean("45%", null, "\r100%", null), "45%\n100%");
});

test("typed text: Enter is \\r, and the expected echo applies backspaces and stops at controls", () => {
	assert.equal(keysOf("a\nb\r\n"), "a\rb\r");
	assert.equal(echoOf("bob\n"), "bob\n");
	assert.equal(echoOf("bpb\x7f\x7fob\n"), "bob\n");
	assert.equal(echoOf("ls\x03more"), "ls");
});

test("text of written-out control keys becomes the keys; escapes inside other text stay", () => {
	assert.equal(controlsOf("\\u0003"), "\x03");
	assert.equal(controlsOf("\\u0003\\u0004"), "\x03\x04");
	assert.equal(controlsOf("\x03"), "\x03");
	assert.equal(controlsOf("print('\\u0041')"), "print('\\u0041')");
	assert.equal(controlsOf("\\u001b[A\\u001bOB\n"), "\x1b[A\x1bOB\n");
	// Escapes inside other text are meant literally: code typed into a REPL.
	for (const code of ["console.log(JSON.parse('{\"m\":\"a\\u000ab\"}'))\n", 'x = "\\u0004"\n', "printf '\\\\u0003'\n", "a\\u0003"]) {
		assert.equal(controlsOf(code), code);
	}
});

test("the guard reads the unfinished input and the new text as one script", () => {
	assert.equal(guardSend("", "rm -rf /tmp/x\n").blocked, true);
	const first = guardSend("", "rm -r");
	assert.deepEqual(first, { blocked: false, input: "rm -r" });
	assert.equal(guardSend(first.input, "f /tmp/x\n").blocked, true);
	assert.equal(guardSend("", "cd /\rrm -rf x\r").blocked, true);
	// A line continued with a backslash stays part of the next send.
	const continued = guardSend("", "rm -r \\\n");
	assert.equal(continued.blocked, false);
	assert.equal(guardSend(continued.input, " -f x\n").blocked, true);
	// Ctrl-C and Ctrl-U clear the line; after Enter the line starts again.
	assert.deepEqual(guardSend("rm -r", "\x03"), { blocked: false, input: "" });
	assert.deepEqual(guardSend("rm -r", "\x15ls\n"), { blocked: false, input: "" });
	assert.equal(guardSend("", "echo ok\n").input, "");
});

test("a result keeps the last 8 KB, cut at a line start where possible", () => {
	const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
	const { text, cut } = lastOf(lines);
	assert.equal(cut, true);
	assert.ok(text.length <= RESULT_CHARS && text.startsWith("line "), text.slice(0, 20));
	assert.ok(text.endsWith("line 1999"));
	const long = `https://example.com/${"x".repeat(9000)}`;
	assert.equal(lastOf(long).text.length, RESULT_CHARS);
	assert.deepEqual(lastOf("short"), { text: "short", cut: false });
});

function term() {
	const t = { log: "" };
	t.term = new Term((text) => (t.log += text));
	return t;
}

test("results show unread output once, without the echo of typed text", () => {
	const t = term();
	t.term.push("Name? ");
	assert.deepEqual(t.term.take(), { text: "Name? ", cut: false });
	assert.equal(t.log, "Name? ");
	t.term.typed("bob\n");
	t.term.push("bob\r\nHello, bob\r\n> ");
	assert.equal(t.term.take().text, "Hello, bob\n> ");
	assert.equal(t.log, "Name? bob\nHello, bob\n> ");
	assert.equal(t.term.take().text, "");
	// Echo that does not match (a program printing on its own) counts as output.
	t.term.typed("x\n");
	t.term.push("nope\r\n");
	assert.equal(t.term.take().text, "nope\n");
	// ^C is not matched as echo.
	t.term.typed("\x03");
	t.term.push("^C\r\n");
	assert.equal(t.term.take().text, "^C\n");
});

test("a secret printed in pieces across a quiet pause is still hidden", () => {
	const t = term();
	t.term.push("Code: ");
	t.term.typed("ABCDEF\n", true);
	t.term.push("ABCDEF\r\nYou typed: ABC");
	t.term.flush(true); // the quiet flush
	const first = t.term.take().text;
	t.term.push("DEF\r\n");
	t.term.flush(true);
	const second = t.term.take().text;
	assert.equal(t.log, "Code: \nYou typed: [user input hidden]\n");
	assert.doesNotMatch(first + second, /ABC|DEF/);
	assert.equal(first + second, "Code: \nYou typed: [user input hidden]\n");
	// What only looks like the start of a secret is written once the line goes on.
	t.term.push("AB");
	t.term.flush(true);
	assert.equal(t.term.peek(), "");
	t.term.push("X\r\n");
	assert.equal(t.term.take().text, "ABX\n");
	// The final flush writes everything.
	t.term.push("ABC");
	t.term.flush();
	assert.match(t.log, /ABC$/);
});

test("a secret's echo is left out of the log too, even when it comes in pieces", () => {
	const t = term();
	t.term.push("Code: ");
	t.term.typed("123456\n", true);
	t.term.push("123");
	t.term.flush();
	t.term.push("456\r\nWelcome\r\n");
	assert.equal(t.log, "Code: \nWelcome\n");
	assert.equal(t.term.take().text, "Code: \nWelcome\n");
	// Output that is not the echo is kept whole.
	t.term.typed("abc\n", true);
	t.term.push("ab-oops\r\n");
	assert.equal(t.log, "Code: \nWelcome\n-oops\n");
});

test("a line the user typed is replaced wherever it shows up later: a redraw, or after other output", () => {
	for (const output of ["\x1b[0G\x1b[2K? Code: 424242\r\nok\r\n", "\r\x1b[K? Code: 424242\r\nok\r\n", "checking...\r\n424242\r\nok\r\n"]) {
		const t = term();
		t.term.push("? Code: ");
		t.term.take();
		t.term.typed("424242\n", true);
		t.term.push(output);
		const shown = t.term.take().text;
		assert.doesNotMatch(t.log, /424242/, JSON.stringify(output));
		assert.doesNotMatch(shown, /424242/, JSON.stringify(output));
		assert.match(shown, /ok\n$/);
	}
	// What is around the line still reads right, and the mark itself is not replaced again.
	for (const [line, expected] of [["main", "Switched to branch '[user input hidden]'"], ["user", "hello [user input hidden]"]]) {
		const r = term();
		r.term.typed(`${line}\n`, true);
		r.term.push(`${line}\r\n${expected.replace("[user input hidden]", line)}\r\n`);
		r.term.take();
		assert.equal(r.log, `\n${expected}\n`);
	}
	// A very short line is not removed from other output, only from its own echo.
	const t = term();
	t.term.typed("y\n", true);
	t.term.push("y\r\nyes, copying\r\n");
	assert.equal(t.log, "\nyes, copying\n");
});

test("output not taken stays unread, and a flood keeps only the newest", () => {
	const t = term();
	t.term.push("a\r\n");
	assert.equal(t.term.peek(), "a\n");
	t.term.push("b");
	assert.equal(t.term.take().text, "a\nb");
	t.term.push(`${"y".repeat(100)}\n`.repeat(1000));
	const { text, cut } = t.term.take();
	assert.equal(cut, true);
	assert.ok(text.length <= RESULT_CHARS);
});

test("a wait ends a second after the last output, and echo is not output", async () => {
	const t = term();
	t.term.typed("bob\n");
	const started = Date.now();
	const waiting = t.term.wait({ fresh: true, seconds: 10, ended: () => false });
	t.term.push("bob\r\n");
	await new Promise((r) => setTimeout(r, 1500));
	// Only echo so far: still waiting.
	t.term.push("Hello\r\n");
	assert.equal(await waiting, "quiet");
	const took = Date.now() - started;
	assert.ok(took >= 1500 + QUIET_MS - 50, `${took} ms`);
	assert.equal(t.term.take().text, "Hello\n");
});

test("a wait for a new send ignores output already unread; an empty wait returns it at once", async () => {
	const t = term();
	t.term.push("old\r\n");
	await new Promise((r) => setTimeout(r, QUIET_MS + 50));
	assert.equal(await t.term.wait({ fresh: true, seconds: 0.3, ended: () => false }), "timeout");
	const started = Date.now();
	assert.equal(await t.term.wait({ fresh: false, seconds: 5, ended: () => false }), "quiet");
	assert.ok(Date.now() - started < 100);
});

test("a wait ends when the command ends, or on abort", async () => {
	const t = term();
	let ended = false;
	const waiting = t.term.wait({ fresh: true, seconds: 10, ended: () => ended });
	ended = true;
	t.term.wake();
	assert.equal(await waiting, "ended");
	const controller = new AbortController();
	const aborted = t.term.wait({ fresh: true, seconds: 10, signal: controller.signal, ended: () => false });
	controller.abort();
	assert.equal(await aborted, "aborted");
});

test("editing keys the guard does not model block a line that mentions rm", () => {
	// Ctrl-W and arrow keys could turn these into rm -rf in a line editor.
	assert.equal(guardSend("", "rm -r junk\x17-f x\n").blocked, true);
	assert.equal(guardSend("", "rm -r x\x1b[D\x1b[Df\n").blocked, true);
	assert.equal(guardSend("", "ls\x1b[A\n").blocked, false);
});

test("a very long line with no newline costs the same per chunk, and keeps every character", () => {
	let logged = "";
	const term = new Term((text) => (logged += text));
	const chunk = "x".repeat(4096);
	const started = Date.now();
	for (let index = 0; index < 512; index++) term.push(chunk);
	// Before the line was broken, 2 MB on one line took about 6 s.
	assert.ok(Date.now() - started < 1500, `${Date.now() - started}ms`);
	term.push("\n");
	assert.equal(logged.replaceAll("\n", "").length, 512 * 4096);
});
