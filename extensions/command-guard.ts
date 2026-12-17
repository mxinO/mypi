// Refuses `rm` with a force option, the guard Codex keeps even with approvals off
// (openai/codex codex-rs/shell-command/src/command_safety/is_dangerous_command.rs), and adds one
// system-prompt rule about irreversible actions, close to Claude Code's. It covers the shell tools
// mypi ships, `bash` (foreground or background), in parent sessions and subagent children alike.
//
// This is a guard against accidents, not a sandbox: like Codex it reads the literal script only, so
// `$cmd -rf`, a script file, or another program that deletes files is not seen.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SHELL_TOOLS = new Set(["bash"]);

// The wording was reviewed by Claude Sonnet, Claude Fable, GPT and Gemini against Codex's and Claude
// Code's own text. Two constraints shaped it: the block message must not teach a way around the
// block (Codex's "use a safer approach" and an earlier "without -f" did), and the prompt must not
// mention the guard, which would read as a promise that dangerous commands are caught. Keep both.
export const RULE =
	"Deleting files you did not create in this task, discarding uncommitted changes (git reset --hard, git checkout --, git clean) and force-pushing can destroy work that cannot be recovered. Do these only when the user asked for that result; otherwise prefer a reversible step (move aside, stash, new commit) or ask. Look at what a path contains before deleting it. Cleaning up files you created in this task is fine, unless someone else has since changed them.";

// Close to Codex's and Claude Code's git rules; reviewed in three rounds by the same four model families.
export const GIT_RULE =
	"Unless the user asked for it (an earlier instruction counts), do not commit, amend, create branches, push, change git config or skip hooks (--no-verify). Changes you did not make, whether staged, unstaged or untracked, are someone else's work: do not revert, overwrite or commit them unless the user asked.";

export const REASON =
	"Blocked: forced rm (-f/--force) is not allowed. Unless the user asked for this exact deletion, or you created every one of these targets in this task and no one else has changed them since, do not delete them another way (another command, tool or script); move them aside or ask the user.";

// Codex's limit; a deeper chain of wrappers is treated as dangerous.
const MAX_DEPTH = 8;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
// Shell keywords that can come before the program a simple command runs.
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Programs that run the command given in their remaining arguments, with their options that take a
// value. `env`, `find`, `trap`, `su`, the shells and the two lists after this one are handled separately below.
const WRAPPERS: Record<string, string[]> = {
	sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "-R", "--user", "--group", "--host", "--prompt", "--chdir"],
	doas: ["-u", "-C"],
	nice: ["-n", "--adjustment"],
	nohup: [],
	command: [],
	builtin: [],
	coproc: [],
	exec: ["-a"],
	time: ["-f", "-o", "--format", "--output"],
	stdbuf: ["-i", "-o", "-e"],
	xargs: ["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-a", "--max-args", "--max-procs", "--max-lines", "--max-chars", "--delimiter", "--arg-file"],
	setsid: [],
	busybox: [],
	ionice: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"],
	srun: [
		"-A", "-c", "-C", "-d", "-D", "-e", "-G", "-i", "-J", "-L", "-m", "-M", "-n", "-N", "-o", "-p", "-q", "-r", "-S", "-t", "-T", "-w", "-W", "-x",
		"--account", "--chdir", "--constraint", "--container-image", "--container-mounts", "--container-workdir", "--cpus-per-task", "--error",
		"--export", "--gpus", "--gres", "--job-name", "--mem", "--nodelist", "--nodes", "--ntasks", "--output", "--partition", "--qos",
		"--reservation", "--time",
	],
};
// Wrappers whose options are followed by one argument before the command: a duration, a CPU mask, a
// priority, a lock file.
const BEFORE_COMMAND: Record<string, string[]> = {
	timeout: ["-s", "-k", "--signal", "--kill-after"],
	taskset: [],
	chrt: [],
	flock: ["-w", "-E", "--wait", "--timeout", "--conflict-exit-code"],
};
// Programs that run their remaining arguments, joined, as a shell script (`ssh` after the host).
const JOINED: Record<string, string[]> = {
	eval: [],
	watch: ["-n", "--interval", "-q", "--equexit"],
	ssh: ["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w", "-B"],
};

/** True when a shell script runs `rm` with a force option anywhere it can be read literally. */
export function hasForcedRm(script: string, depth = 0): boolean {
	return parseCommands(script).some((argv) => isForcedRm(argv, depth));
}

interface Program { name?: string; args: string[]; layers: number; split?: string }

/**
 * The program a simple command runs, after shell keywords, assignments and wrappers with their
 * options. `layers` counts the wrappers; `split` is a script given to `env -S`.
 */
function unwrap(argv: string[]): Program {
	let words = argv;
	for (let layers = 0; layers <= MAX_DEPTH; layers++) {
		let start = 0;
		for (;;) {
			if (words[start] === "function") start += 2; // `function name { ...; }`
			else if (KEYWORDS.has(words[start]) || ASSIGNMENT.test(words[start] ?? "")) start++;
			else break;
		}
		const name = words[start]?.split("/").pop();
		const args = words.slice(start + 1);
		if (name !== undefined && name in WRAPPERS) {
			words = args.slice(afterOptions(args, WRAPPERS[name]));
		} else if (name !== undefined && name in BEFORE_COMMAND) {
			const at = afterOptions(args, BEFORE_COMMAND[name]) + 1;
			// `flock FILE -c SCRIPT`
			if (name === "flock" && (args[at] === "-c" || args[at] === "--command")) return { args: [], layers: layers + 1, split: args[at + 1] ?? "" };
			words = args.slice(at);
		} else if (name !== undefined && name in JOINED) {
			const at = afterOptions(args, JOINED[name]) + (name === "ssh" ? 1 : 0);
			return { args: [], layers: layers + 1, split: args.slice(at).join(" ") };
		} else if (name === "su") {
			const flag = args.findIndex((arg) => arg === "-c" || arg === "--command");
			return { args: [], layers: layers + 1, split: flag < 0 ? "" : (args[flag + 1] ?? "") };
		} else if (name === "env") {
			let i = 0;
			for (; i < args.length && (args[i].startsWith("-") || ASSIGNMENT.test(args[i])); i++) {
				const arg = args[i];
				if (arg === "--") { i++; break; }
				// The split string's words come first; the arguments after it follow them unsplit.
				if (arg === "--split-string") return { args: [], layers: layers + 1, split: splitThen(args[i + 1] ?? "", args.slice(i + 2)) };
				if (arg.startsWith("--split-string=")) return { args: [], layers: layers + 1, split: splitThen(arg.slice(15), args.slice(i + 1)) };
				if (arg === "--unset" || arg === "--chdir" || arg === "--argv0") { i++; continue; }
				if (arg.startsWith("--") || !arg.startsWith("-")) continue;
				// A short-option cluster such as `-iS'…'` or `-uNAME`: `u`, `C` and `a` take the rest as their value.
				for (let at = 1; at < arg.length; at++) {
					const rest = arg.slice(at + 1);
					if (arg[at] === "S") return { args: [], layers: layers + 1, split: rest ? splitThen(rest, args.slice(i + 1)) : splitThen(args[i + 1] ?? "", args.slice(i + 2)) };
					if (arg[at] === "u" || arg[at] === "C" || arg[at] === "a") { if (!rest) i++; break; }
				}
			}
			words = args.slice(i);
		} else {
			return { name, args, layers };
		}
	}
	return { args: [], layers: MAX_DEPTH + 1 };
}

/** `env -S`'s split string, then the arguments after it, each quoted to stay one word. */
function splitThen(split: string, rest: string[]): string {
	return [split, ...rest.map((arg) => `'${arg.replace(/'/g, "'\\''")}'`)].join(" ");
}

function isForcedRm(argv: string[], depth: number): boolean {
	const { name, args, layers, split } = unwrap(argv);
	depth += layers;
	if (depth > MAX_DEPTH) return true;
	if (split !== undefined) return hasForcedRm(split, depth);
	if (name === "rm") {
		const end = args.indexOf("--");
		return (end < 0 ? args : args.slice(0, end)).some((arg) =>
			arg.startsWith("--") ? arg.length > 2 && "--force".startsWith(arg) : /^-.*f/.test(arg));
	}
	if (name === "find") {
		return args.some((arg, i) => {
			if (!["-exec", "-execdir", "-ok", "-okdir"].includes(arg)) return false;
			const rest = args.slice(i + 1);
			const end = rest.findIndex((word) => word === ";" || word === "+");
			return isForcedRm(end < 0 ? rest : rest.slice(0, end), depth + 1);
		});
	}
	if (name === "trap") {
		const action = args[0] === "--" ? args[1] : args[0];
		return action !== undefined && !action.startsWith("-") && hasForcedRm(action, depth + 1);
	}
	if (name !== undefined && SHELLS.has(name)) {
		const flag = args.findIndex(isCommandFlag);
		if (flag < 0) return false;
		const script = args[flag + 1] === "--" ? args[flag + 2] : args[flag + 1];
		return script !== undefined && hasForcedRm(script, depth + 1);
	}
	return false;
}

const isCommandFlag = (arg: string) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg);

/** True when a command is a shell that reads its script from stdin: `-s`, or no `-c` and no script file. */
function readsScriptFromStdin(argv: string[]): boolean {
	const { name, args } = unwrap(argv);
	if (name === undefined || !SHELLS.has(name) || args.some(isCommandFlag)) return false;
	let i = 0;
	while (i < args.length && /^[-+]./.test(args[i]) && args[i] !== "--") {
		if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(args[i])) return true;
		// -o/+o and -O/+O (also ending a bundle such as -euo), --rcfile and --init-file take a value.
		i += /^[-+][a-zA-Z]*[oO]$/.test(args[i]) || args[i] === "--rcfile" || args[i] === "--init-file" ? 2 : 1;
	}
	return i >= args.length; // no script-file operand
}

/** Index of the first argument after a wrapper's options; `withValue` options take the next word. */
function afterOptions(args: string[], withValue: string[]): number {
	let i = 0;
	while (i < args.length && args[i].startsWith("-") && args[i] !== "-") {
		if (args[i] === "--") return i + 1;
		if (withValue.includes(args[i])) {
			i += 2;
			continue;
		}
		// A cluster of short options: the first that takes a value takes the rest of the word, or the
		// next word when it is last (`sudo -iu root`, `sudo -uroot`).
		let next = 1;
		if (/^-[A-Za-z]{2,}/.test(args[i])) {
			const letters = args[i].slice(1);
			const at = [...letters].findIndex((letter) => withValue.includes(`-${letter}`));
			if (at === letters.length - 1) next = 2;
		}
		i += next;
	}
	return i;
}

interface Heredoc { delimiter: string; tabs: boolean; quoted: boolean; owner: string[] }

/**
 * Splits a script into simple commands of literal words. Quotes are removed; `$(...)`, backticks
 * and `<(...)`/`>(...)`, unquoted or in double quotes, are parsed as commands of their own, as are
 * substitutions in an unquoted here-document and a here-document fed to a shell. Redirection
 * targets, other here-document bodies, arithmetic and comments are dropped. Unbalanced input is
 * read as far as it goes.
 */
export function parseCommands(script: string): string[][] {
	const commands: string[][] = [];
	let argv: string[] = [];
	let word: string | null = null;
	let quoted = false; // the current word has quoted or escaped characters
	let skipNextWord = false; // the word after a redirection operator is a file name
	let heredoc: false | "plain" | "tabs" = false; // that word is a here-document delimiter
	const pending: Heredoc[] = [];
	const append = (text: string) => { word = (word ?? "") + text; };
	const endWord = () => {
		if (word !== null) {
			if (heredoc) pending.push({ delimiter: word, tabs: heredoc === "tabs", quoted, owner: argv });
			else if (!skipNextWord) argv.push(word);
			skipNextWord = false;
			heredoc = false;
		}
		word = null;
		quoted = false;
	};
	const endCommand = () => {
		endWord();
		skipNextWord = false;
		heredoc = false;
		if (argv.length) commands.push(argv);
		argv = [];
	};
	const substitute = (inner: string) => commands.push(...parseCommands(inner));

	for (let i = 0; i < script.length; i++) {
		const c = script[i];
		if (c === "\\") {
			if (script[i + 1] !== "\n") { append(script[i + 1] ?? ""); quoted = true; }
			i++;
		} else if (c === "'") {
			const end = script.indexOf("'", i + 1);
			const stop = end < 0 ? script.length : end;
			append(script.slice(i + 1, stop));
			quoted = true;
			i = stop;
		} else if (c === "$" && script[i + 1] === "'") { // ANSI-C quoting, where \' does not end it
			let text = "";
			for (i += 2; i < script.length && script[i] !== "'"; i++) text += script[i] === "\\" ? script[++i] ?? "" : script[i];
			append(text);
			quoted = true;
		} else if (c === '"') {
			append("");
			quoted = true;
			for (i++; i < script.length && script[i] !== '"'; i++) {
				if (script[i] === "\\") append(script[++i] ?? "");
				else if (script[i] === "$" && script[i + 1] === "(") i = substitution(script, i + 1, substitute, append);
				else if (script[i] === "`") {
					const end = closingBacktick(script, i + 1);
					substitute(script.slice(i + 1, end));
					i = end;
				} else append(script[i]);
			}
		} else if (c === "$" && script[i + 1] === "(") {
			i = substitution(script, i + 1, substitute, append);
		} else if (c === "`") {
			const end = closingBacktick(script, i + 1);
			substitute(script.slice(i + 1, end));
			i = end;
		} else if (c === "#" && word === null) {
			while (i + 1 < script.length && script[i + 1] !== "\n") i++;
		} else if (c === " " || c === "\t") {
			endWord();
		} else if ((c === "<" || c === ">") && script[i + 1] === "(") { // process substitution
			i = substitution(script, i + 1, substitute, append);
		} else if (c === ">" || c === "<" || (c === "&" && script[i + 1] === ">")) { // `&>` and `&>>` too
			if (word !== null && /^\d+$/.test(word)) word = null; // a file descriptor, as in 2>&1
			endWord();
			if (c === "<" && script[i + 1] === "<" && script[i + 2] !== "<") {
				i++;
				heredoc = script[i + 1] === "-" ? "tabs" : "plain";
				if (heredoc === "tabs") i++;
			}
			while (script[i + 1] === ">" || script[i + 1] === "<" || script[i + 1] === "&" || script[i + 1] === "|") i++;
			skipNextWord = true;
		} else if (word === null && isArithmetic(script, i)) {
			const end = closingParen(script, i + 1); // arithmetic (( ... )), whose substitutions still run
			substitutionsIn(script.slice(i + 2, end), substitute);
			i = end;
		} else if (c === "\n") {
			endCommand();
			for (const doc of pending.splice(0)) {
				const lines: string[] = [];
				while (i < script.length) {
					const next = script.indexOf("\n", i + 1);
					const end = next < 0 ? script.length : next;
					const line = script.slice(i + 1, end);
					i = end;
					if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
					lines.push(line);
				}
				const body = lines.join("\n");
				if (readsScriptFromStdin(doc.owner)) substitute(body);
				else if (!doc.quoted) substitutionsIn(body, substitute);
			}
		} else if (";&|()".includes(c)) {
			endCommand();
		} else {
			append(c);
		}
	}
	endCommand();
	return commands;
}

/**
 * Reads the `(...)` opening at `open` (after `$`, `<` or `>`): parses it as commands, appends its
 * text to the current word, and returns the index of the closing `)`. `$((...))` is arithmetic.
 */
function substitution(script: string, open: number, substitute: (inner: string) => void, append: (text: string) => void): number {
	const end = closingParen(script, open + 1);
	if (!isArithmetic(script, open)) substitute(script.slice(open + 1, end));
	else substitutionsIn(script.slice(open + 2, end), substitute); // $(( ... $(cmd) ... ))
	append(script.slice(open - 1, end + 1));
	return end;
}

/**
 * True when the `(` at `open` starts `((...))` arithmetic. Bash reads `((cmd) )`, with the inner
 * `)` not directly followed by `)`, as nested subshells instead.
 */
function isArithmetic(script: string, open: number): boolean {
	return script[open] === "(" && script[open + 1] === "(" && script[closingParen(script, open + 2) + 1] === ")";
}

/** Parses the `$(...)` and backtick substitutions in text that is otherwise not run, like an unquoted here-document. */
function substitutionsIn(text: string, substitute: (inner: string) => void): void {
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\\") i++;
		else if (text[i] === "$" && text[i + 1] === "(") {
			const end = closingParen(text, i + 2);
			if (!isArithmetic(text, i + 1)) substitute(text.slice(i + 2, end));
			else substitutionsIn(text.slice(i + 3, end), substitute);
			i = end;
		} else if (text[i] === "`") {
			const end = closingBacktick(text, i + 1);
			substitute(text.slice(i + 1, end));
			i = end;
		}
	}
}

/** Index of the `)` closing a `(` whose body starts at `from`, skipping quoted text. */
function closingParen(script: string, from: number): number {
	let depth = 1;
	for (let i = from; i < script.length; i++) {
		const c = script[i];
		if (c === "\\") i++;
		else if (c === "'") i = Math.max(script.indexOf("'", i + 1), i);
		else if (c === '"') {
			for (i++; i < script.length && script[i] !== '"'; i++) if (script[i] === "\\") i++;
		} else if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return i;
	}
	return script.length;
}

function closingBacktick(script: string, from: number): number {
	for (let i = from; i < script.length; i++) {
		if (script[i] === "\\") i++;
		else if (script[i] === "`") return i;
	}
	return script.length;
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", (event) => {
		if (!SHELL_TOOLS.has(event.toolName)) return;
		const command = (event.input as { command?: unknown }).command;
		if (typeof command === "string" && hasForcedRm(command)) return { block: true, reason: REASON };
	});

	pi.on("before_agent_start", (event) => {
		const rules = event.systemPromptOptions.promptGuidelines;
		for (const rule of [RULE, GIT_RULE]) if (!rules.includes(rule)) rules.push(rule);
	});
}
