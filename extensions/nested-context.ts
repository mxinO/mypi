// Claude Code's nested CLAUDE.md: Pi loads AGENTS.md (or CLAUDE.md) only from cwd up to the root, so
// the instructions of a subfolder (a package in a monorepo) are never seen. Claude Code loads a
// subfolder's CLAUDE.md the first time the model reads a file there; mypi does the same, adding the
// subfolder's file to the result of the first tool that touches it: `read`, `edit` and `write`, Pi's
// `ls`, `grep` and `find`, and a `bash` command naming a file or folder there (models often `cat` and
// `ls` in bash; a word counts only if it names something that exists). Codex says each AGENTS.md
// applies to its folder and below, deeper ones taking precedence, and caps project docs at 32 KiB.
//
// What the model already has is read from its context, not kept here: each result that carries a file
// names it in its details, so a file is added again once compaction or /tree drops that result, and
// not again after a resume. Folders git ignores (unless cwd is ignored too), node_modules and .git
// are skipped: a dependency's AGENTS.md is for its own developers. Calls a codemode script makes are
// left alone: the script, not the model, gets their results. Pi's --no-context-files turns this off.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveToolPath } from "./file-guard.ts";

/** The names Pi looks for in each folder, in its order; the first that is a file is used. */
export const CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
export const MAX_BYTES = 32 * 1024;
/** Bytes of instruction files one result adds; the rest are added by the next access to their folder. */
const RESULT_BYTES = 32 * 1024;
const FILE_TOOLS = new Set(["read", "edit", "write"]);
const SEARCH_TOOLS = new Set(["ls", "grep", "find"]);
const MAX_WORDS = 200;
/** The details key naming the files a result carries (real paths). */
export const DETAILS_KEY = "mypiNestedContext";
const SKIPPED = new Set(["node_modules", ".git"]);

/** The folders strictly below `cwd` that hold `path`, outermost first; none when it is not below cwd. */
export function foldersBelow(cwd: string, path: string): string[] {
	const rel = relative(cwd, dirname(path));
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return [];
	const parts = rel.split(sep);
	const folders: string[] = [];
	const nested = inRepository(cwd);
	for (let i = 0; i < parts.length; i++) {
		if (SKIPPED.has(parts[i]!)) break;
		const folder = join(cwd, ...parts.slice(0, i + 1));
		// Another repository cloned inside this one (a dependency, or one being studied) is not this
		// project: its instructions are not loaded. A submodule's `.git` is a file, so a submodule's are.
		if (nested && isDirectory(join(folder, ".git"))) break;
		folders.push(folder);
	}
	return folders;
}

const isDirectory = (path: string) => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

const repositories = new Map<string, boolean>();
/** Whether `cwd` is in a git repository (a `.git` in it or a folder above); asked once per cwd. */
function inRepository(cwd: string): boolean {
	let known = repositories.get(cwd);
	if (known !== undefined) return known;
	known = false;
	for (let folder = cwd; ; folder = dirname(folder)) {
		try {
			statSync(join(folder, ".git"));
			known = true;
			break;
		} catch {}
		if (dirname(folder) === folder) break;
	}
	repositories.set(cwd, known);
	return known;
}

/** The words of a shell command that may be paths: split at spaces, quotes and operators, globs cut off. */
export function commandWords(command: string): string[] {
	// A here-document's body is data, not paths: `cat > f <<EOF ... EOF` keeps only `cat > f`. Only
	// a body whose end line is found is left out (`$((1<<2))` is no here-document).
	const script = command.replace(/<<-?\s*(['"]?)([\w.-]+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, "\n");
	const words = new Set<string>();
	for (const raw of script.split(/[\s;|&<>()`'"=]+/)) {
		if (words.size >= MAX_WORDS) break;
		const glob = raw.search(/[*?[{]/);
		const word = glob < 0 ? raw : raw.slice(0, raw.lastIndexOf("/", glob) + 1);
		if (word && !word.startsWith("-") && !word.startsWith("$")) words.add(word);
	}
	return [...words];
}

/** The paths a tool call touches, as a file or a folder; for bash, those its words name that exist. */
export function touched(toolName: string, input: Record<string, unknown>, cwd: string): { path: string; folder: boolean }[] {
	const stat = (path: string) => {
		try {
			return statSync(path);
		} catch {
			return undefined;
		}
	};
	if (FILE_TOOLS.has(toolName)) return typeof input.path === "string" ? [{ path: resolveToolPath(input.path, cwd), folder: false }] : [];
	if (SEARCH_TOOLS.has(toolName)) {
		const path = resolveToolPath(typeof input.path === "string" ? input.path : ".", cwd);
		return [{ path, folder: stat(path)?.isDirectory() ?? false }];
	}
	if (toolName !== "bash" || typeof input.command !== "string") return [];
	const paths: { path: string; folder: boolean }[] = [];
	for (const word of commandWords(input.command)) {
		let path: string;
		try {
			path = resolveToolPath(word, cwd);
		} catch {
			continue; // file://host/x and the like
		}
		const info = stat(path);
		if (info) paths.push({ path, folder: info.isDirectory() });
	}
	return paths;
}

/** The context file in `folder`, as Pi picks it, or undefined. */
export function contextFileIn(folder: string): string | undefined {
	for (const name of CONTEXT_FILES) {
		const path = join(folder, name);
		try {
			if (statSync(path).isFile()) return path;
		} catch {}
	}
	return undefined;
}

// Reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with the same care.
const LEAD = "Project instructions from ";

/** The block added to a tool result: the file, why it is there, its scope, and what outranks it. */
export function nestedText(path: string, content: string, userFile?: string): string {
	let body = content.replace(/^\uFEFF/, "");
	let note = "";
	const size = Buffer.byteLength(body);
	if (size > MAX_BYTES) {
		const cut = Buffer.from(body).subarray(0, MAX_BYTES).toString("utf8").replace(/\uFFFD$/, "");
		const line = cut.lastIndexOf("\n");
		body = line > 0 ? cut.slice(0, line) : cut;
		note = `\n(Truncated: the first ${Buffer.byteLength(body)} of ${size} bytes are shown. Read ${path} if you need the rest.)`;
	}
	return (
		`${LEAD}${path}, added because you accessed a path in or below that file's folder. They apply to work in that folder and below, along with the project instructions in your system prompt; where they differ from instructions for a folder above this one, these take precedence. ${
			userFile
				? `The rest of your system prompt, the user's own instructions file (${userFile}) and the user's instructions in this conversation take precedence over all other project instructions, including the ones below.`
				: "The rest of your system prompt and the user's instructions in this conversation take precedence over all project instructions, including the ones below."
		}\n` +
		`<project_instructions path="${path}">\n${body}\n</project_instructions>${note}`
	);
}

/** The nested files the model has in context: those the results in `entries` name in their details. */
export function filesInContext(entries: any[]): Set<string> {
	const files = new Set<string>();
	for (const entry of entries) {
		const message = entry?.type === "message" ? entry.message : undefined;
		if (message?.role !== "toolResult") continue;
		const named = message.details?.[DETAILS_KEY];
		if (Array.isArray(named)) for (const file of named) if (typeof file === "string") files.add(file);
	}
	return files;
}

/** Whether git ignores `folder` (false outside a repository or without git). */
function gitIgnores(cwd: string, folder: string): boolean {
	const result = spawnSync("git", ["-C", cwd, "check-ignore", "-q", "--", folder], { stdio: "ignore", timeout: 5_000 });
	return result.status === 0;
}

function realOr(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** The tool result with the blocks added: first for bash, whose output the TUI shows by its end. */
export function withBlocks(event: { toolName: string; content: any[]; details?: unknown; structuredContent?: unknown }, blocks: string[], files: string[]) {
	const text = blocks.join("\n\n");
	const content =
		event.toolName === "bash"
			? [{ type: "text" as const, text: `${text}\n\n` }, ...event.content]
			: [...event.content, { type: "text" as const, text: `\n\n${text}` }];
	const details = event.details && typeof event.details === "object" && !Array.isArray(event.details) ? event.details : {};
	return { content, details: { ...details, [DETAILS_KEY]: files }, structuredContent: event.structuredContent as any };
}

export default function (pi: ExtensionAPI) {
	if (process.argv.includes("--no-context-files") || process.argv.includes("-nc")) return;
	// Files added to a result the session does not hold yet (real path to call id): parallel calls in
	// one turn add each once.
	const pending = new Map<string, string>();
	const ignored = new Map<string, boolean>();
	const ignoredByGit = (cwd: string, folder: string) => {
		let skip = ignored.get(folder);
		if (skip === undefined) ignored.set(folder, (skip = gitIgnores(cwd, folder)));
		return skip;
	};

	// The user's own instructions file, which Pi puts in the system prompt among the project ones. Pi
	// loads it first, from its agent dir; every other file is in cwd or a folder above it.
	let userFile: string | undefined;
	pi.on("before_agent_start", (event, ctx) => {
		const first = event.systemPromptOptions.contextFiles?.[0]?.path;
		const down = first === undefined ? ".." : relative(resolve(dirname(first)), resolve(ctx.cwd));
		const above = down !== ".." && !down.startsWith(`..${sep}`) && !isAbsolute(down);
		userFile = first !== undefined && !above ? first : undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.parentToolCallId !== undefined) return;
		// A failed file tool touched nothing; a failed command (a test that fails) still worked there.
		if (event.isError && event.toolName !== "bash") return;
		const folders = new Set<string>();
		for (const { path, folder } of touched(event.toolName, event.input, ctx.cwd)) {
			// For a folder, a name inside it, so the folder itself counts.
			const inside = folder ? join(path, "x") : path;
			let below = foldersBelow(ctx.cwd, inside);
			// A cwd or path reached through a symlink.
			if (below.length === 0) below = foldersBelow(realOr(ctx.cwd), join(realOr(dirname(inside)), "x"));
			for (const each of below) folders.add(each);
		}
		const found: { file: string; key: string }[] = [];
		const keys = new Set<string>();
		for (const folder of folders) {
			const file = contextFileIn(folder);
			if (!file) continue;
			// Asked only where there is a file; git also ignores whatever is below an ignored folder. In a
			// cwd git ignores (a scratch folder in a repository), every folder is, so none is skipped.
			if (ignoredByGit(ctx.cwd, folder) && !ignoredByGit(ctx.cwd, ctx.cwd)) continue;
			const key = realOr(file);
			if (keys.has(key)) continue;
			keys.add(key);
			found.push({ file, key });
		}
		if (found.length === 0) return;

		const have = filesInContext(ctx.sessionManager.buildContextEntries() as any[]);
		const stored = new Set<string>();
		for (const entry of ctx.sessionManager.getEntries() as any[]) {
			if (entry?.type === "message" && entry.message?.role === "toolResult") stored.add(entry.message.toolCallId);
		}
		for (const [key, callId] of pending) {
			if (stored.has(callId)) pending.delete(key);
			else have.add(key);
		}

		const blocks: string[] = [];
		const files: string[] = [];
		let bytes = 0;
		for (const { file, key } of found) {
			if (have.has(key)) continue;
			let content: string;
			try {
				content = readFileSync(file, "utf8");
			} catch {
				continue;
			}
			const block = nestedText(file, content, userFile);
			// Not marked as in context, so a later access to its folder adds it.
			if (blocks.length && bytes + Buffer.byteLength(block) > RESULT_BYTES) continue;
			bytes += Buffer.byteLength(block);
			pending.set(key, event.toolCallId);
			blocks.push(block);
			files.push(key);
		}
		if (blocks.length === 0) return;
		return withBlocks(event, blocks, files);
	});
}
