// mypi's `bash`: Pi's own bash tool plus Claude Code's `run_in_background`. Pi's definition does all
// the work (command prefix, session environment, truncation, rendering); this file only swaps in shell
// operations that can run a command in the background, or move a foreground command there once it has
// run for MOVE_MINUTES. Background commands live in shell-core.ts; their notifications go through
// tasks.ts like subagents'. Subagents keep Pi's plain bash (see tasks.ts).
//
// The model-facing text was reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with
// the same care.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import type { BashOperations, ExtensionAPI, ExtensionContext, TruncationResult } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createLocalBashOperations, getShellConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { cliPath } from "./agent-helpers.ts";
import { BASH_NOTE, CAP_BYTES, CAP_LINES, Capture, type Exit, MOVE_MINUTES, type Output, type Shells, tailOf } from "./shell-core.ts";
import { snapshotFunctions, withFunctions } from "./shell-snapshot.ts";
import { prepareTty, type TtyRun, ttyUnavailable } from "./tty.ts";

// Pi's description says it keeps the last lines; mypi keeps the first and the last, from its own file
// (Capture in shell-core.ts).
const PI_TRUNCATION = "Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file.";
const TRUNCATION = "Output over 2000 lines or 16KB keeps up to 1000 lines or 8KB from each end, whichever is less, and the whole output is saved to a file the result names.";

// The live tests shorten the move; nothing else sets this.
const moveAfterMs = (Number(process.env.MYPI_TEST_MOVE_SECONDS) || MOVE_MINUTES * 60) * 1000;

const BACKGROUND_PARAM = "Start the command in the background and return at once; only when you can continue without its result.";
const TTY_PARAM =
	"Run the command in a terminal with its input open, so task_send can answer its prompts. Only for commands that prompt for input, such as a login, an installer or a REPL; not for full-screen programs such as editors. Implies run_in_background; the result shows its first output.";
/** How long a `tty` command's start waits for its first output. */
const TTY_START_SECONDS = 10;

/** Thrown through Pi's bash when a foreground command moves to the background. */
class Moved extends Error {
	readonly id: string;
	readonly file: string;
	readonly tail: string;
	constructor(id: string, file: string, tail: string) {
		super("moved to the background");
		this.id = id;
		this.file = file;
		this.tail = tail;
	}
}

/**
 * Where a session's command output goes: a private directory under the system temporary directory.
 * The output is for this run, so it is left to the system's temporary-file cleanup. The shared
 * parent must be our own directory (not a symlink) and is kept readable by us alone, or output could leak.
 */
export function outputDir(ctx: ExtensionContext): string {
	const base = join(tmpdir(), `mypi-${userInfo().uid}`);
	mkdirSync(base, { recursive: true, mode: 0o700 });
	const info = lstatSync(base);
	if (!info.isDirectory() || info.uid !== userInfo().uid) {
		throw new Error(`${base} is not a directory of this user, so mypi's output files cannot go there. Do not change or remove it; tell the user.`);
	}
	// Ours, but made with a looser mode (as earlier versions did): only we can replace it, so tighten it.
	if (info.mode & 0o077) chmodSync(base, 0o700);
	const dir = join(base, ctx.sessionManager.getSessionId());
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

type Snapshot = { load?: string };
/**
 * The line that loads the user's shell functions, by shell, once captured. Taken once per process
 * (Pi re-creates extensions on /new, /resume and /fork), in the background: commands that run before
 * it is ready run without it.
 */
const snapshots = new Map<string, Snapshot>();

/** How Pi's shell operations ended a command that did not return an exit code. */
function exitOf(error: unknown): Exit {
	const message = error instanceof Error ? error.message : String(error);
	if (message === "aborted") return { aborted: true };
	const timeout = /^timeout:(\d+(?:\.\d+)?)/.exec(message);
	return timeout ? { timeout: Number(timeout[1]) } : { error: message };
}

const text = (line: string) => ({ content: [{ type: "text" as const, text: line }], details: {} });

/**
 * Returns a function that registers the `bash` override; tasks.ts calls it at session start (settings
 * are readable only then). A subagent (`child`) gets foreground commands only, with the same output
 * file and cut: its final answer ends it, so a background command would hang it or die unreported.
 */
export function shellTool(pi: ExtensionAPI, shells: Shells, owner: () => string) {
	return (ctx: ExtensionContext, child = false) => {
		const settings = pi.getSettings() as { shellPath?: string; shellCommandPrefix?: string };
		const shellPath = settings.shellPath ? cliPath(settings.shellPath) : undefined;
		const local = createLocalBashOperations({ shellPath });
		const base = createBashToolDefinition(process.cwd(), { shellPath, commandPrefix: settings.shellCommandPrefix });
		// A missing custom shell fails each command with Pi's own error; it must not fail session start.
		let shell: string | undefined;
		try {
			shell = getShellConfig(shellPath).shell;
		} catch {
			shell = undefined;
		}
		// A failed capture (or an unusable output directory) leaves commands as Pi runs them.
		if (shell && !snapshots.has(shell)) {
			const login = shell;
			const snapshot: Snapshot = {};
			snapshots.set(login, snapshot);
			void Promise.resolve()
				.then(() => snapshotFunctions(login, join(outputDir(ctx), "functions.sh")))
				.then(
					(load) => void (snapshot.load = load),
					() => undefined,
				);
		}

		pi.registerTool({
			...base,
			description: base.description.replace(PI_TRUNCATION, TRUNCATION) + (child ? "" : BASH_NOTE),
			parameters: child
				? base.parameters
				: Type.Object({
						...base.parameters.properties,
						run_in_background: Type.Optional(Type.Boolean({ description: BACKGROUND_PARAM })),
						tty: Type.Optional(Type.Boolean({ description: TTY_PARAM })),
					}),
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const { run_in_background, tty: asTty, ...input } = params as { command: string; timeout?: number; run_in_background?: boolean; tty?: boolean };
				// A child's schema has neither; arguments it sends anyway are ignored.
				const tty = !child && asTty;
				const background = !child && (run_in_background || tty);
				if (tty) {
					const unavailable = ttyUnavailable();
					if (unavailable) throw new Error(unavailable);
				}
				let started: { id: string; file: string } | undefined;
				// A foreground command's output, in mypi's own file once it is long; Pi's own copy is removed.
				const capture = new Capture(() => join(outputDir(ctx), `bash-${randomBytes(8).toString("hex")}.log`));
				let piFile: string | undefined;
				const piFileOf = (details: unknown) => {
					const path = (details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
					if (path && dirname(path) === tmpdir() && /^pi-bash-[0-9a-f]{16}\.log$/.test(basename(path))) piFile = path;
				};
				const removePiFile = () => {
					if (!piFile) return;
					try {
						unlinkSync(piFile);
					} catch {
						// Already gone.
					}
				};

				// Registers a running command; its end is reported by shell-core. A `tty` command's terminal
				// is prepared here, once its id is known.
				// A foreground command moved to the background keeps the file it was writing (`output`).
				const adopt = (abort: () => void, terminal?: (dir: string, id: string) => TtyRun, output?: Output) => {
					const id = shells.nextId();
					const dir = outputDir(ctx);
					const file = output?.file ?? join(dir, `${id}.log`);
					const run = terminal?.(dir, id);
					try {
						shells.start({ id, command: input.command, file, owner: owner() }, () => (run?.kill(), abort()), run?.input, output);
					} catch (error) {
						run?.cleanup();
						throw error;
					}
					return { id, file, run };
				};
				const report = (id: string, run: Promise<{ exitCode: number | null }>, terminal?: TtyRun) =>
					run.then(
						(result) => shells.exit(id, { exitCode: result.exitCode ?? 1 }),
						(error) => {
							// Pi's timeout and abort reach only `script`'s process group: end the terminal's session too.
							terminal?.kill();
							return shells.exit(id, exitOf(error));
						},
					).finally(() => terminal?.cleanup());

				const operations: BashOperations = {
					exec(command, cwd, options) {
						if (background) {
							// Checked here so the model gets this error as the tool result, not a later message.
							if (options.signal?.aborted) throw new Error("aborted");
							if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
							const controller = new AbortController();
							const shell = getShellConfig(shellPath).shell;
							const { id, file, run } = adopt(() => controller.abort(), tty ? (dir, id) => prepareTty(dir, id, command, shell, options.env) : undefined);
							started = { id, file };
							const exec = run ? local.exec(run.command, cwd, { ...options, env: run.env, signal: controller.signal, onData: (data) => shells.write(id, data) }) : local.exec(command, cwd, { ...options, signal: controller.signal, onData: (data) => shells.write(id, data) });
							report(id, exec, run);
							return Promise.resolve({ exitCode: 0 });
						}
						// A timeout is the model's own limit: such a command stays in the foreground, as a child's all do.
						if (child || options.timeout !== undefined) return local.exec(command, cwd, { ...options, onData: (data) => (capture.write(data), options.onData(data)) });
						return foreground(command, cwd, options);
					},
				};

				const foreground: BashOperations["exec"] = (command, cwd, options) => {
					const controller = new AbortController();
					const onAbort = () => controller.abort();
					if (options.signal?.aborted) controller.abort();
					else options.signal?.addEventListener("abort", onAbort, { once: true });
					let moved: string | undefined;
					const onData = (data: Buffer) => {
						if (moved) return shells.write(moved, data);
						options.onData(data);
						capture.write(data);
					};
					const run = local.exec(command, cwd, { ...options, signal: controller.signal, onData });
					let settled = false;
					return new Promise((resolve, reject) => {
						const timer = setTimeout(() => {
							// A command that ended, or that Esc is killing, is not moved.
							if (settled || controller.signal.aborted) return;
							try {
								const output = capture.open();
								if (!output) return;
								const { id, file } = adopt(() => controller.abort(), undefined, output);
								moved = id;
								options.signal?.removeEventListener("abort", onAbort);
								report(id, run);
								reject(new Moved(id, file, tailOf(shells.tail(id))));
							} catch {
								// The session is closing, or the output directory is unusable: the command stays in the foreground.
							}
						}, moveAfterMs);
						run.then(
							(result) => {
								settled = true;
								clearTimeout(timer);
								options.signal?.removeEventListener("abort", onAbort);
								if (!moved) resolve(result);
							},
							(error) => {
								settled = true;
								clearTimeout(timer);
								options.signal?.removeEventListener("abort", onAbort);
								if (!moved) reject(error);
							},
						);
					});
				};

				const commandPrefix = withFunctions(shell ? snapshots.get(shell)?.load : undefined, settings.shellCommandPrefix);
				const definition = createBashToolDefinition(ctx.cwd, { shellPath, commandPrefix, operations });
				const startedText = async ({ id, file }: { id: string; file: string }) => {
					if (!tty) return text(`Started background command ${id}; its output is written to ${file}, and a message reports when it ends.`);
					const first = await shells.read(id, { fresh: false, seconds: TTY_START_SECONDS, signal, first: true });
					if (!first) return text(`Started background command ${id} in a terminal; type into it with task_send. Its output is written to ${file}, and a message reports when it ends.`);
					// The first result already says when the command ended, so no message follows.
					if (shells.get(id)?.status !== "running") return text(`Ran ${id} in a terminal; its output is in ${file}.\n\n${first}`);
					return text(`Started background command ${id} in a terminal; type into it with task_send. Its output is written to ${file}, and a message reports when it ends.\n\n${first}`);
				};
				// Pi's TUI names mypi's file, not Pi's own copy.
				const update: typeof onUpdate = (partial) => {
					piFileOf(partial.details);
					const file = capture.output && !capture.output.error ? capture.output.file : undefined;
					onUpdate?.(file && partial.details ? { ...partial, details: { ...partial.details, fullOutputPath: file } } : partial);
				};
				try {
					const result = await definition.execute(toolCallId, input, signal, update, ctx);
					piFileOf(result.details);
					if (!started) {
						const first = result.content[0];
						if (first?.type !== "text") return result;
						const exitCode = (result as { structuredContent?: { exit_code?: number } }).structuredContent?.exit_code;
						const status = !result.isError ? "" : exitCode !== undefined ? `Command exited with code ${exitCode}` : undefined;
						const own = await capture.result(first.text, status);
						if (!own) return result;
						removePiFile();
						const content = [{ ...first, text: own.text }, ...result.content.slice(1)];
						// Pi's structured result names its own copy, which is gone.
						const structured = result.structuredContent;
						const structuredContent =
							structured && typeof structured === "object" && !Array.isArray(structured) && "full_output_path" in structured
								? { ...structured, full_output_path: capture.output!.file }
								: structured;
						const { cut } = own;
						if (!cut) return { ...result, content, structuredContent, details: undefined };
						// Pi's own shape, so its TUI hides the note and shows the file in its warning.
						const truncation: TruncationResult = {
							content: cut.text,
							truncated: true,
							truncatedBy: "bytes",
							totalLines: cut.totalLines,
							totalBytes: cut.totalBytes,
							outputLines: cut.outputLines,
							outputBytes: Buffer.byteLength(cut.text),
							lastLinePartial: false,
							firstLineExceedsLimit: false,
							maxLines: CAP_LINES,
							maxBytes: CAP_BYTES,
						};
						return { ...result, content, structuredContent, details: { ...(result.details ?? {}), truncation, fullOutputPath: cut.file } };
					}
					return startedText(started);
				} catch (error) {
					// The command runs whatever Pi's bash did after starting it: say so, so it is not started twice.
					if (started) return startedText(started);
					// An abort or a timeout: Pi's error carries the output, and mypi's file all of it.
					if (!(error instanceof Moved)) {
						const own = error instanceof Error ? await capture.result(error.message) : undefined;
						if (!own) throw error;
						removePiFile();
						throw new Error(own.text);
					}
					// The moved command's output goes on in mypi's file.
					removePiFile();
					return text(
						`[Still running after ${MOVE_MINUTES} minutes, so it was moved to the background as ${error.id}; a message reports when it ends. Its output is written to ${error.file}; the last lines so far follow.]\n\n${error.tail || "(no output)"}`,
					);
				}
			},
		});
	};
}
