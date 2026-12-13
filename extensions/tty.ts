// Runs a `tty` command in a pseudo-terminal made by util-linux's `script`, with its input held open
// through a FIFO (docs/interactive-commands.md). The command still runs through Pi's own shell
// operations, so Pi's environment, command prefix, timeout and abort apply; this file only supplies the
// wrapper, the input, and a stop that reaches the terminal's own session.
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { TtyInput } from "./shell-core.ts";

/**
 * What every `tty` command gets, from Codex's unified exec (UNIFIED_EXEC_ENV): programs are asked not
 * to draw (no colour, a dumb terminal, no pagers). The locale is left alone.
 */
export const TTY_ENV = { NO_COLOR: "1", TERM: "dumb", COLORTERM: "", PAGER: "cat", GIT_PAGER: "cat", GH_PAGER: "cat" };

// Inside the terminal, run by Pi's shell: record the session id (this shell's pid, which `script` made
// a session leader), set a size (a terminal made this way starts at 0x0), give the program the user's
// SHELL back, drop the wrapper's variables, and run the command in Pi's shell.
const INIT = [
	'printf %s "$$" > "$MYPI_TTY_SID"',
	"stty rows 40 cols 120 2>/dev/null",
	's=$MYPI_TTY_SH; c=$MYPI_TTY_CMD',
	'if [ -n "$MYPI_TTY_SHELL" ]; then export SHELL="$MYPI_TTY_SHELL"; else unset SHELL; fi',
	"unset MYPI_TTY_INIT MYPI_TTY_IN MYPI_TTY_SID MYPI_TTY_SH MYPI_TTY_CMD MYPI_TTY_SHELL",
	'exec "$s" -c "$c"',
].join("; ");
// Run by Pi's shell outside the terminal. `script -c` runs `$SHELL -c`, so SHELL is Pi's shell here.
const OUTER = 'exec script -qfec "$MYPI_TTY_INIT" /dev/null < "$MYPI_TTY_IN"';

/** Why `tty` cannot run here, or undefined when it can. */
export function ttyUnavailable(): string | undefined {
	if (process.platform !== "linux") return "tty is not available here: it needs Linux for now.";
	const path = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	for (const program of ["script", "mkfifo"]) {
		if (!path.some((dir) => existsSync(join(dir, program)))) return `tty is not available here: it needs the ${program} program, which was not found.`;
	}
	return undefined;
}

export interface TtyRun {
	/** The command for Pi's shell operations, and the environment to run it with. */
	command: string;
	env: NodeJS.ProcessEnv;
	input: TtyInput;
	/** Kills every process in the terminal's session, at once. */
	kill(): void;
	/** Closes and removes the input and the session-id file. */
	cleanup(): void;
}

/** Prepares a `tty` run of `command` (already prefixed by Pi) in Pi's shell `shell`. */
export function prepareTty(dir: string, id: string, command: string, shell: string, env: NodeJS.ProcessEnv | undefined): TtyRun {
	const fifo = join(dir, `${id}.in`);
	const sidFile = join(dir, `${id}.sid`);
	rmSync(fifo, { force: true });
	rmSync(sidFile, { force: true });
	execFileSync("mkfifo", ["-m", "600", fifo]);
	// Read and write, so opening does not wait for a reader and the program never sees end of input;
	// non-blocking, so a full pipe fails the write instead of holding a thread.
	const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
	let open = true;
	let killed = false;
	const base = env ?? process.env;
	return {
		command: OUTER,
		env: {
			...base,
			...TTY_ENV,
			SHELL: shell,
			MYPI_TTY_INIT: INIT,
			MYPI_TTY_IN: fifo,
			MYPI_TTY_SID: sidFile,
			MYPI_TTY_SH: shell,
			MYPI_TTY_CMD: command,
			MYPI_TTY_SHELL: base.SHELL ?? "",
		},
		input: {
			write(bytes) {
				if (!open) throw new Error("closed");
				if (writeSync(fd, bytes) !== bytes.length) throw new Error("partial write");
			},
		},
		kill() {
			// Once: a second scan after the session died could hit a new session that reused its id.
			if (killed) return;
			let sid: number;
			try {
				sid = Number(readFileSync(sidFile, "utf8"));
			} catch {
				return;
			}
			if (!Number.isInteger(sid) || sid <= 1) return;
			killed = true;
			killSession(sid);
		},
		cleanup() {
			if (open) closeSync(fd);
			open = false;
			rmSync(fifo, { force: true });
			rmSync(sidFile, { force: true });
		},
	};
}

/** SIGKILLs every process whose session id is `sid` (field 6 of /proc/<pid>/stat). */
export function killSession(sid: number) {
	let pids: string[];
	try {
		pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
	} catch {
		return;
	}
	for (const pid of pids) {
		let stat: string;
		try {
			stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		} catch {
			continue;
		}
		// The command name is in parentheses and may contain anything; the fields follow the last ")".
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		if (Number(fields[3]) !== sid) continue;
		try {
			process.kill(Number(pid), "SIGKILL");
		} catch {}
	}
}
