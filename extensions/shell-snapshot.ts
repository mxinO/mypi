// Codex's shell snapshot, functions only: the shell functions the user's login shell defines (conda,
// nvm, module and the helpers they call) are captured once and loaded before each command, so a
// command works as it would in the user's terminal. Pi runs `bash -c`, which reads no startup file.
//
// Only functions: exported variables already reach commands through Pi's environment, and aliases
// would change what a command means (`rm` as `rm -i` waits for input that never comes). Only bash:
// `declare -f` is bash's. Codex also captures aliases, options and exports
// (openai/codex codex-rs/core/src/shell_snapshot.rs).
import { spawn } from "node:child_process";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

/** How long the user's startup files may take; Codex allows the same. */
export const SNAPSHOT_SECONDS = 10;
/** More than any real set of functions; a startup file that prints without end is cut here. */
const MAX_BYTES = 8 * 1024 * 1024;
const MARK = "__MYPI_FUNCTIONS__";

/** How long output may still arrive after the shell exits (a detached process can hold the pipe). */
const DRAIN_MS = 500;

/** Runs `shell` with `args`, stdin closed and in its own process group; its stdout if it exits 0 in time. */
function run(shell: string, args: string[], seconds: number, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	return new Promise((done) => {
		const child = spawn(shell, args, { stdio: ["ignore", "pipe", "ignore"], detached: true, env });
		const chunks: Buffer[] = [];
		let bytes = 0;
		let exitCode: number | null = null;
		let settled = false;
		const kill = () => {
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {
				// Already gone.
			}
		};
		// Settles once: on the end of output after an exit, or at a limit. A process a startup file
		// started in a new session (setsid) is beyond the group kill and may keep the pipe open, so
		// the pipe is closed here rather than waited for.
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(drain);
			kill();
			child.stdout.destroy();
			done(ok && exitCode === 0 && bytes <= MAX_BYTES ? Buffer.concat(chunks).toString("utf8") : undefined);
		};
		const timer = setTimeout(() => finish(false), seconds * 1000);
		let drain: NodeJS.Timeout | undefined;
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > MAX_BYTES) return finish(false);
			chunks.push(chunk);
		});
		child.stdout.on("end", () => exitCode !== null && finish(true));
		child.on("error", () => finish(false));
		child.on("exit", (code) => {
			exitCode = code;
			if (child.stdout.readableEnded) return finish(true);
			drain = setTimeout(() => finish(true), DRAIN_MS);
		});
	});
}

/**
 * Captures the functions of `shell`'s interactive login session into `file`, and returns the line
 * that loads them, or undefined when the shell is not bash or the capture failed. Startup files run
 * with no terminal and stdin closed; what they print before the mark is dropped.
 */
export async function snapshotFunctions(shell: string, file: string, options: { seconds?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string | undefined> {
	if (basename(shell) !== "bash") return undefined;
	const seconds = options.seconds ?? SNAPSHOT_SECONDS;
	const env = options.env ?? process.env;
	const output = await run(shell, ["-lic", `unset -f command_not_found_handle 2>/dev/null; printf '\\n%s\\n' ${MARK}; declare -f`], seconds, env);
	const at = output?.lastIndexOf(`\n${MARK}\n`) ?? -1;
	if (!output || at < 0) return undefined;
	const functions = output.slice(at + MARK.length + 2);
	if (!functions.trim()) return undefined;
	// `declare -f` prints extended patterns (bash-completion has many): they parse only with extglob
	// on, and bash checks it again when a pattern is matched, so it stays on. It only makes valid what
	// would otherwise be a syntax error (`!(`, `@(`), so no valid command changes meaning.
	const draft = `${file}.draft`;
	writeFileSync(draft, `shopt -s extglob\n${functions}`, { mode: 0o600 });
	// Loaded as a command would load it: a file that fails or warns here would do so in every command.
	if ((await run(shell, ["-c", `. ${quote(draft)} 2>&1 || echo failed`], seconds, env)) !== "") {
		rmSync(draft, { force: true });
		return undefined;
	}
	renameSync(draft, file);
	// A file removed later (a temporary-file cleanup) is skipped rather than an error in every command.
	return `[ -r ${quote(file)} ] && . ${quote(file)}`;
}

/** `text` as one single-quoted shell word. */
export const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The command prefix with the functions loaded first, so the user's own prefix can use or redefine them. */
export const withFunctions = (load: string | undefined, prefix: string | undefined) => (load ? (prefix ? `${load}\n${prefix}` : load) : prefix);
