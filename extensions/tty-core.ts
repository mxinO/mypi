// The terminal side of `tty` commands (docs/interactive-commands.md), free of Pi imports so tests can
// drive it: the line cleaner that keeps their output readable, the unread output that results show,
// echo matching, and the guard's view of what is typed into them. shell-core.ts owns the commands.
import { hasForcedRm } from "./command-guard.ts";

/** A wait ends after output has been quiet this long. */
export const QUIET_MS = 1000;
/** A result shows at most this much of the unread output. */
export const RESULT_CHARS = 8 * 1024;
/** Unread output kept in memory; more is still in the output file. */
const UNREAD_KEEP = 32 * 1024;
/** The most text one send may type. A pipe takes up to 4096 bytes in one piece, or nothing. */
export const SEND_BYTES = 4096;
/** A line the user types is replaced wherever it shows up once it is at least this long. */
const SECRET_MIN = 4;
/** What replaces a line the user typed, so output around it still reads right. */
export const TYPED_MARK = "[user input hidden]";

const ESC = "\x1b";
const CARRY_MAX = 4096;
/** A line kept open for cursor moves up to this many characters, then written with a line break. */
const LINE_MAX = 4096;

/**
 * Turns a terminal's output into lines as a person would see them: `\r` returns to the line start so
 * that what follows overwrites it, a backspace moves back, `ESC [ K` cuts the line at the cursor,
 * `ESC [ n G` moves to column n and `ESC [ 2 K` clears the line; other escape sequences are removed,
 * even when split across chunks. A line is written whole when it ends, so a progress bar leaves its
 * last state. `flush` writes an unfinished line (a prompt); what is written cannot be taken back, so a
 * flushed line that is then changed is written again whole on a new line.
 */
export class LineCleaner {
	private line: string[] = [];
	private col = 0;
	/** Code points of `line` already written. */
	private flushed = 0;
	/** A written code point was changed since. */
	private dirty = false;
	/** An unfinished escape sequence from the previous chunk. */
	private carry = "";

	/** Takes output; returns the text to append to the log. */
	push(chunk: string): string {
		let out = "";
		const text = this.carry + chunk;
		this.carry = "";
		let i = 0;
		while (i < text.length) {
			const code = text.codePointAt(i)!;
			const char = String.fromCodePoint(code);
			if (char === ESC) {
				const end = escapeEnd(text, i);
				if (end < 0) {
					// A sequence never ended (a stray OSC) is dropped rather than kept growing.
					const rest = text.slice(i);
					if (rest.length <= CARRY_MAX) this.carry = rest;
					break;
				}
				this.escape(text.slice(i, end));
				i = end;
				continue;
			}
			i += char.length;
			if (char === "\n") out += this.commit();
			else if (char === "\r") this.col = 0;
			else if (char === "\b") this.col = Math.max(0, this.col - 1);
			else if (char === "\t" || code >= 0x20) {
				if (code !== 0x7f && !(code >= 0x80 && code < 0xa0)) this.put(char);
				// A very long line (minified JSON, say) is broken, so each chunk costs the same.
				if (this.line.length >= LINE_MAX && this.col >= this.line.length) out += this.commit();
			}
		}
		return out;
	}

	/** The text `flush` would write now. */
	pending(): string {
		if (this.dirty) return this.line.length ? `\n${this.line.join("")}` : "";
		return this.line.slice(this.flushed).join("");
	}

	/** Writes the unfinished line, if any, but for its last `keep` code points. */
	flush(keep = 0): string {
		if (this.dirty && !this.line.length) return "";
		const upTo = this.line.length - Math.min(keep, this.line.length - (this.dirty ? 0 : this.flushed));
		const out = this.dirty ? `\n${this.line.slice(0, upTo).join("")}` : this.line.slice(this.flushed, upTo).join("");
		this.flushed = upTo;
		this.dirty = false;
		return out;
	}

	private put(char: string) {
		while (this.line.length < this.col) this.line.push(" ");
		if (this.col < this.line.length) {
			if (this.line[this.col] !== char && this.col < this.flushed) this.dirty = true;
			this.line[this.col] = char;
		} else this.line.push(char);
		this.col++;
	}

	private cut(at: number) {
		if (at >= this.line.length) return;
		if (at < this.flushed) this.dirty = true;
		this.line.length = at;
	}

	private escape(sequence: string) {
		if (sequence[1] !== "[") return;
		const final = sequence[sequence.length - 1];
		const param = sequence.slice(2, -1);
		const n = Number.parseInt(param, 10);
		if (final === "K") {
			if (!param || param === "0") this.cut(this.col);
			else if (param === "2") this.cut(0);
		} else if (final === "G") this.col = Math.max(0, (Number.isNaN(n) ? 1 : n) - 1);
		else if (final === "D") this.col = Math.max(0, this.col - (Number.isNaN(n) || n < 1 ? 1 : n));
		else if (final === "C") this.col += Number.isNaN(n) || n < 1 ? 1 : n;
		// A program's column is not trusted: `ESC[999999999G` would have the next character pad the line
		// out to it, one array slot at a time, and freeze the process.
		this.col = Math.min(this.col, LINE_MAX);
	}

	private commit(): string {
		// Trailing spaces dropped by a scan from the end: `/ +$/` is quadratic on a long run of spaces
		// followed by anything else.
		const joined = this.line.join("");
		let end = joined.length;
		while (end > 0 && joined[end - 1] === " ") end--;
		const whole = joined.slice(0, end);
		let out: string;
		if (this.dirty) out = whole ? `\n${whole}\n` : "\n";
		else out = `${[...whole].slice(this.flushed).join("")}\n`;
		this.line = [];
		this.col = 0;
		this.flushed = 0;
		this.dirty = false;
		return out;
	}
}

/** The index after the escape sequence at `start`, or -1 if the text ends inside it. */
function escapeEnd(text: string, start: number): number {
	const kind = text[start + 1];
	if (kind === undefined) return -1;
	if (kind === "[") {
		// Parameters and intermediates, then a final byte.
		for (let i = start + 2; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (code >= 0x40 && code <= 0x7e) return i + 1;
			if (code < 0x20 || code > 0x3f) return i;
		}
		return -1;
	}
	if ("]PX^_".includes(kind)) {
		// A string ended by BEL or ESC \.
		for (let i = start + 2; i < text.length; i++) {
			if (text[i] === "\x07") return i + 1;
			if (text[i] === ESC) return text[i + 1] === undefined ? -1 : i + (text[i + 1] === "\\" ? 2 : 0);
		}
		return -1;
	}
	// Intermediates, then a final byte (ESC ( B, ESC 7, ESC =).
	for (let i = start + 1; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0x30 && code <= 0x7e) return i + 1;
		if (code < 0x20 || code > 0x2f) return i;
	}
	return -1;
}

/** What a terminal sends for typed text: Enter is `\r`. */
export const keysOf = (text: string) => text.replace(/\r?\n/g, "\r");

const CONTROL_ESCAPE = /\\u00([01][0-9a-fA-F]|7[fF])/g;
/** Text that is only keys: control escapes, each maybe with a key's tail (`[A`, `OB`), then maybe Enter. */
const ONLY_KEYS = /^(?:\\u00(?:[01][0-9a-fA-F]|7[fF])(?:\[[0-9;]*[A-Za-z~]|O[A-Za-z])?)+\n?$/;

/**
 * The model's text with written-out control escapes (`\u0003`, `\u001b[A`) turned into the keys, when
 * the text is nothing but keys. Some models cannot emit a control character in a tool call and write
 * the escape instead, as the description spells it. An escape inside other text (a string in code
 * typed into a REPL) is meant literally and stays.
 */
export const controlsOf = (text: string) =>
	ONLY_KEYS.test(text) ? text.replace(CONTROL_ESCAPE, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))) : text;

/**
 * The echo a terminal shows for typed text, as the cleaner writes it: Enter ends a line and
 * backspaces remove what they delete. It stops at any other control character (Ctrl-C echoes as
 * `^C`), so what follows counts as output.
 */
export function echoOf(text: string): string {
	const out: string[] = [];
	for (const char of text.replace(/\r\n?/g, "\n")) {
		if (char === "\n" || char === "\t" || char >= " ") {
			if (char === "\x7f") {
				if (out.length && out[out.length - 1] !== "\n") out.pop();
			} else out.push(char);
		} else if (char === "\b") {
			if (out.length && out[out.length - 1] !== "\n") out.pop();
		} else break;
	}
	return out.join("");
}

/**
 * The guard for text typed into a terminal, which can be a shell. `input` is the command's
 * unfinished input (typed since the last Enter, plus lines continued with `\`); the check reads it
 * and the new text as one script. Returns whether to block, and the unfinished input after the send.
 */
export function guardSend(input: string, text: string): { blocked: boolean; input: string } {
	let lines: string[] = [];
	let line = "";
	const all = input + text;
	for (const char of all) {
		if (char === "\r" || char === "\n") {
			lines.push(line);
			line = "";
		} else if (char === "\x03" || char === "\x15") line = "";
		else if (char === "\x7f" || char === "\b") line = [...line].slice(0, -1).join("");
		else line += char;
	}
	const script = [...lines, line].join("\n");
	// Keys this does not model (Ctrl-W, arrows and other escapes) can rewrite a line: such a line that
	// mentions rm is blocked rather than guessed at.
	const edited = /[\x00-\x08\x0b-\x1f\x7f]/.test(script.replace(/\t/g, "")) && /\brm\b/.test(script);
	const blocked = edited || hasForcedRm(script);
	// Lines continued with a backslash are still one command.
	let kept = lines.length;
	while (kept > 0 && lines[kept - 1].endsWith("\\")) kept--;
	lines = lines.slice(kept);
	return { blocked, input: lines.length ? `${lines.join("\n")}\n${line}` : line };
}

/** Cuts text to its last RESULT_CHARS, at a line start where possible. */
export function lastOf(text: string): { text: string; cut: boolean } {
	if (text.length <= RESULT_CHARS) return { text, cut: false };
	let tail = text.slice(-RESULT_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
	const newline = tail.indexOf("\n");
	if (newline >= 0 && newline < tail.length - 1) tail = tail.slice(newline + 1);
	return { text: tail, cut: true };
}

export type WaitEnd = "quiet" | "ended" | "timeout" | "aborted";

/**
 * A `tty` command's terminal: cleans its output into the log (`sink`) and keeps what no result has
 * shown yet. Typed text that the terminal echoes is left out of results. A line the user types may be
 * a secret: its echo is left out of the log too (the model may read the log), and the line is
 * replaced by TYPED_MARK wherever it shows up later, since prompt libraries redraw the answered line.
 */
export class Term {
	readonly cleaner = new LineCleaner();
	/** The command's unfinished input, for the guard. */
	input = "";
	private readonly sink: (text: string) => void;
	/** Logged text from offset `base` on; everything from `mark` on is unread. */
	private text = "";
	private base = 0;
	private mark = 0;
	/** Unread text was dropped from memory (it is in the log). */
	private lost = false;
	/** Where typed text was sent, and the echo expected there. */
	private echo?: { at: number; text: string };
	/** The rest of a secret's echo, still to be left out of the log. */
	private hidden = "";
	/** Lines the user typed, replaced in everything later logged or shown. */
	private readonly secrets: string[] = [];
	private secretPattern?: RegExp;
	/** The unread output as last seen, and when it last changed. */
	private seen = "";
	private changes = 0;
	private lastChange = 0;
	private readonly waiters = new Set<() => void>();

	constructor(sink: (text: string) => void) {
		this.sink = sink;
	}

	push(chunk: string) {
		this.commit(this.cleaner.push(chunk));
		this.changed();
	}

	/**
	 * Writes the unfinished line. With `hold`, an end that may begin a secret is kept back, so a
	 * secret printed in pieces across a quiet pause is still matched whole.
	 */
	flush(hold = false) {
		this.commit(this.cleaner.flush(hold ? [...this.held(this.cleaner.pending())].length : 0));
	}

	/** Marks typed text, whose echo is then left out of results (and of the log, for a secret). */
	typed(text: string, secret = false) {
		this.flush();
		const echo = echoOf(text);
		this.echo = { at: this.end, text: echo };
		// Only the text before Enter: the line break stays, so the next line does not join the prompt.
		const line = secret ? echo.split("\n")[0] : "";
		this.hidden = line;
		// A very short line ("y") would also cut ordinary output; its plain echo is still removed.
		if (line.length >= SECRET_MIN && !this.secrets.includes(line)) {
			this.secrets.push(line);
			// Longest first, in one pass, so the mark is never matched again.
			const parts = [...this.secrets].sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			this.secretPattern = new RegExp(parts.join("|"), "g");
		}
	}

	/** Takes the unread output, which then counts as read: call only when it goes to the model. */
	take(): { text: string; cut: boolean } {
		this.flush(true);
		const { text, cut } = lastOf(this.unread());
		const result = { text, cut: cut || this.lost };
		this.mark = this.end;
		this.echo = undefined;
		this.lost = false;
		this.seen = "";
		this.trim();
		return result;
	}

	/** The unread output without taking it (print mode shows it on stderr). */
	peek(): string {
		return this.unread();
	}

	/**
	 * Waits until the output has been quiet for QUIET_MS, the command ends (`ended`, checked when
	 * `wake` is called), `seconds` pass, or `signal` aborts. The quiet wait starts at the first output
	 * after the call (or at once if `fresh` is false and unread output is waiting); echo is not output.
	 */
	wait(options: { fresh: boolean; seconds: number; signal?: AbortSignal; ended: () => boolean }): Promise<WaitEnd> {
		const { signal, ended } = options;
		const changes = this.changes;
		const armed = () => this.changes !== changes || (!options.fresh && this.seen !== "");
		return new Promise((resolve) => {
			let quiet: NodeJS.Timeout | undefined;
			const finish = (end: WaitEnd) => {
				clearTimeout(quiet);
				clearTimeout(limit);
				this.waiters.delete(check);
				signal?.removeEventListener("abort", check);
				resolve(end);
			};
			const check = () => {
				if (signal?.aborted) return finish("aborted");
				if (ended()) return finish("ended");
				if (!armed()) return;
				const left = this.lastChange + QUIET_MS - Date.now();
				if (left <= 0) return finish("quiet");
				clearTimeout(quiet);
				quiet = setTimeout(check, left);
			};
			const limit = setTimeout(() => finish("timeout"), options.seconds * 1000);
			this.waiters.add(check);
			signal?.addEventListener("abort", check, { once: true });
			check();
		});
	}

	/** Re-checks every wait (the command ended). */
	wake() {
		for (const check of [...this.waiters]) check();
	}

	private get end() {
		return this.base + this.text.length;
	}

	/** The unread output, the current line included, without the echo of typed text. */
	private unread(): string {
		// The logged text was redacted when it was committed; only the unfinished line is not yet.
		const pending = this.redact(this.cleaner.pending());
		const held = this.held(pending);
		const view = this.text.slice(this.mark - this.base) + pending.slice(0, pending.length - held.length);
		if (!this.echo) return view;
		const at = Math.max(0, this.echo.at - this.mark);
		const after = view.slice(at);
		let same = 0;
		while (same < after.length && same < this.echo.text.length && after[same] === this.echo.text[same]) same++;
		return view.slice(0, at) + after.slice(same);
	}

	private commit(out: string) {
		if (this.hidden && out) {
			// The echo starts where the log ends (typed() flushed); it may come in pieces.
			let same = 0;
			while (same < out.length && same < this.hidden.length && out[same] === this.hidden[same]) same++;
			this.hidden = same < out.length ? "" : this.hidden.slice(same);
			out = out.slice(same);
		}
		out = this.redact(out);
		if (!out) return;
		this.sink(out);
		this.text += out;
		this.trim();
	}

	/** The longest end of `text` that is a proper start of a secret. */
	private held(text: string): string {
		let held = "";
		for (const secret of this.secrets) {
			for (let n = Math.min(secret.length - 1, text.length); n > held.length; n--) {
				if (text.endsWith(secret.slice(0, n))) {
					held = secret.slice(0, n);
					break;
				}
			}
		}
		return held;
	}

	private redact(text: string): string {
		return this.secretPattern ? text.replace(this.secretPattern, () => TYPED_MARK) : text;
	}

	private trim() {
		const keepFrom = Math.max(this.mark, this.end - UNREAD_KEEP);
		if (keepFrom <= this.base) return;
		if (keepFrom > this.mark) {
			this.mark = keepFrom;
			this.lost = true;
		}
		this.text = this.text.slice(keepFrom - this.base);
		this.base = keepFrom;
	}

	private changed() {
		const now = this.unread();
		if (now !== this.seen) {
			this.seen = now;
			if (now) {
				this.changes++;
				this.lastChange = Date.now();
			}
		}
		for (const check of [...this.waiters]) check();
	}
}
