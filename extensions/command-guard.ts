// Refuses `rm` with a force option, the guard Codex keeps even with approvals off
// (openai/codex codex-rs/shell-command/src/command_safety/is_dangerous_command.rs), and adds one
// system-prompt rule about irreversible actions, close to Claude Code's. It covers the shell tools
// mypi ships, `bash` and `bg_run`, in parent sessions and subagent children alike.
//
// This is a guard against accidents, not a sandbox: like Codex it reads the literal script only, so
// `$cmd -rf`, a script file, or another program that deletes files is not seen.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SHELL_TOOLS = new Set(["bash", "bg_run"]);

// The wording was reviewed by Claude Sonnet, Claude Fable, GPT and Gemini against Codex's and Claude
// Code's own text. Two constraints shaped it: the block message must not teach a way around the
// block (Codex's "use a safer approach" and an earlier "without -f" did), and the prompt must not
// mention the guard, which would read as a promise that dangerous commands are caught. Keep both.
export const RULE =
	"Deleting files you did not create in this task, discarding uncommitted changes (git reset --hard, git checkout --, git clean) and force-pushing can destroy work that cannot be recovered. Do these only when the user asked for that result; otherwise prefer a reversible step (move aside, stash, new commit) or ask. Look at what a path contains before deleting it. Cleaning up files you created in this task is fine, unless someone else has since changed them.";

export const REASON =
	"Blocked: forced rm (-f/--force) is not allowed. Unless the user asked for this exact deletion, do not delete these targets another way (another command, tool or script); move them aside or ask the user.";

// Codex's limit; a deeper chain of wrappers is treated as dangerous.
const MAX_DEPTH = 8;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
// Words that can start a simple command without being the program it runs.
const LEADING_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "command", "exec", "nohup"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** True when a shell script runs `rm` with a force option anywhere it can be read literally. */
export function hasForcedRm(script: string, depth = 0): boolean {
	return parseCommands(script).some((argv) => isForcedRm(argv, depth));
}

function isForcedRm(argv: string[], depth: number): boolean {
	if (depth > MAX_DEPTH) return true;
	let start = 0;
	while (start < argv.length && (LEADING_WORDS.has(argv[start]) || ASSIGNMENT.test(argv[start]))) start++;
	const words = argv.slice(start);
	const name = words[0]?.split("/").pop();
	const args = words.slice(1);
	switch (name) {
		case "rm":
			return args.some((arg, i) => !args.slice(0, i).includes("--") && arg !== "--" &&
				(arg === "--force" || (/^-[^-]/.test(arg) && arg.includes("f"))));
		case "sudo":
			return isForcedRm(args, depth + 1);
		case "env": {
			let i = 0;
			while (i < args.length && (args[i] === "-i" || args[i] === "--ignore-environment" || ASSIGNMENT.test(args[i]))) i++;
			if (args[i] === "--") i++;
			return isForcedRm(args.slice(i), depth + 1);
		}
		case "trap": {
			const action = args[0] === "--" ? args[1] : args[0];
			return action !== undefined && !action.startsWith("-") && hasForcedRm(action, depth + 1);
		}
		default:
			if (name && SHELLS.has(name)) {
				const flag = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
				return flag >= 0 && args[flag + 1] !== undefined && hasForcedRm(args[flag + 1], depth + 1);
			}
			return false;
	}
}

/**
 * Splits a script into simple commands of literal words. Quotes are removed; `$(...)` and
 * backticks, unquoted or in double quotes, are parsed as commands of their own. Redirection
 * targets, here-document bodies and comments are dropped. Unbalanced input is read as far as it goes.
 */
export function parseCommands(script: string): string[][] {
	const commands: string[][] = [];
	let argv: string[] = [];
	let word: string | null = null;
	let skipNextWord = false; // the word after a redirection operator is a file name
	let heredoc: boolean | "tabs" = false; // that word is a here-document delimiter
	const delimiters: { word: string; tabs: boolean }[] = [];
	const endWord = () => {
		if (word !== null) {
			if (heredoc) delimiters.push({ word, tabs: heredoc === "tabs" });
			else if (!skipNextWord) argv.push(word);
			skipNextWord = heredoc = false;
		}
		word = null;
	};
	const endCommand = () => {
		endWord();
		if (argv.length) commands.push(argv);
		argv = [];
	};
	const substitute = (inner: string) => commands.push(...parseCommands(inner));

	for (let i = 0; i < script.length; i++) {
		const c = script[i];
		if (c === "\\") {
			if (script[i + 1] !== "\n") word = (word ?? "") + (script[i + 1] ?? "");
			i++;
		} else if (c === "'") {
			const end = script.indexOf("'", i + 1);
			const stop = end < 0 ? script.length : end;
			word = (word ?? "") + script.slice(i + 1, stop);
			i = stop;
		} else if (c === '"') {
			word = word ?? "";
			for (i++; i < script.length && script[i] !== '"'; i++) {
				if (script[i] === "\\") word += script[++i] ?? "";
				else if (script[i] === "$" && script[i + 1] === "(") {
					const end = closingParen(script, i + 2);
					substitute(script.slice(i + 2, end));
					word += script.slice(i, end + 1);
					i = end;
				} else if (script[i] === "`") {
					const end = closingBacktick(script, i + 1);
					substitute(script.slice(i + 1, end));
					i = end;
				} else word += script[i];
			}
		} else if (c === "$" && script[i + 1] === "(") {
			const end = closingParen(script, i + 2);
			substitute(script.slice(i + 2, end));
			word = (word ?? "") + script.slice(i, end + 1);
			i = end;
		} else if (c === "`") {
			const end = closingBacktick(script, i + 1);
			substitute(script.slice(i + 1, end));
			i = end;
		} else if (c === "#" && word === null) {
			while (i + 1 < script.length && script[i + 1] !== "\n") i++;
		} else if (c === " " || c === "\t") {
			endWord();
		} else if (c === ">" || c === "<") {
			if (word !== null && /^\d+$/.test(word)) word = null; // a file descriptor, as in 2>&1
			endWord();
			if (c === "<" && script[i + 1] === "<" && script[i + 2] !== "<") {
				i++;
				heredoc = script[i + 1] === "-" ? "tabs" : true;
				if (heredoc === "tabs") i++;
			}
			while (script[i + 1] === ">" || script[i + 1] === "<" || script[i + 1] === "&" || script[i + 1] === "|") i++;
			skipNextWord = true;
		} else if (c === "\n") {
			endCommand();
			// Skip each pending here-document body, up to its delimiter line.
			for (const { word: delimiter, tabs } of delimiters.splice(0)) {
				while (i < script.length) {
					const next = script.indexOf("\n", i + 1);
					const end = next < 0 ? script.length : next;
					const line = script.slice(i + 1, end);
					i = end;
					if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
				}
			}
		} else if (";&|()".includes(c)) {
			endCommand();
		} else {
			word = (word ?? "") + c;
		}
	}
	endCommand();
	return commands;
}

/** Index of the `)` closing a `$(` whose body starts at `from`, skipping quoted text. */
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
		if (!rules.includes(RULE)) rules.push(RULE);
	});
}
