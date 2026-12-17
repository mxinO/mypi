// Claude Code's read-before-edit check: `edit` and `write` refuse an existing file the model has not
// read in its current context (since the last compaction or /tree move), or one that changed after it last read or wrote it, so a change made from a
// stale view does not undo someone else's work. Pi's own tools check neither.
//
// A file's version is its device, inode, size and modification time, as Pi's getFileRevision keeps
// it (minus the change time, which a chmod moves). A partial read counts as a read, as in Claude Code.
// Each session (a subagent too) keeps its own versions, so a file another agent changed must be read
// again.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const UNICODE_SPACES = /[  -   　]/g;

/**
 * A tool's path as Pi's tools resolve it (path-utils' resolveToCwd, which Pi does not export): a
 * leading `@` dropped, unicode spaces made plain, `~` and `file://` expanded, then resolved against cwd.
 */
export function resolveToolPath(input: string, cwd: string): string {
	let path = input.replace(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
	else if (path.startsWith("file://")) path = fileURLToPath(path);
	return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/** The file's identity (its real path) and version, or undefined when it does not exist. */
export function versionOf(path: string): { key: string; version: string } | undefined {
	try {
		const key = realpathSync(path);
		const info = statSync(key, { bigint: true });
		if (!info.isFile()) return undefined;
		return { key, version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}` };
	} catch {
		return undefined;
	}
}

// Reviewed in three rounds by Claude Sonnet, Claude Fable, GPT and Gemini; change it with the same care.
export const guardTexts = {
	notRead: (path: string, tool: "edit" | "write") =>
		tool === "edit"
			? `Blocked: ${path} has not been read in your current context (a compaction or /tree move clears earlier reads). Read it with the read tool before you edit it. Do not bypass this check.`
			: `Blocked: ${path} already exists and has not been read in your current context (a compaction or /tree move clears earlier reads). Read it with the read tool before you overwrite it. Do not bypass this check.`,
	changed: (path: string) =>
		`Blocked: ${path} changed since you last read, edited or wrote it (by one of your commands, another agent or the user). Read it again with the read tool, then apply your change to the current contents without undoing the other changes. Do not bypass this check.`,
};

/** The versions a session has seen, and the check `edit` and `write` must pass. */
export class FileVersions {
	private seen = new Map<string, string>();
	/** Edits and writes let through and not yet ended, by tool call id. */
	private running = new Map<string, { key: string; tool: "edit" | "write" }>();

	/** Records the version of a file the model has just read or written. */
	saw(path: string): void {
		const current = versionOf(path);
		if (current) this.seen.set(current.key, current.version);
	}

	/**
	 * Records a read that started at version `start`: if the file changed while it ran, the start is
	 * kept, so the next edit is refused as changed (or as not read, if the file did not exist yet),
	 * unless the change was the model's own edit or write, already recorded.
	 */
	sawRead(path: string, start: string | undefined): void {
		const current = versionOf(path);
		// An edit or write that ran beside the read may already have recorded the current version.
		if (current && start !== undefined && this.seen.get(current.key) !== current.version) this.seen.set(current.key, start);
	}

	/** Forgets every version: the reads are no longer in the model's context. */
	clear(): void {
		this.seen.clear();
	}

	/**
	 * Why `tool` may not change `path` now, or undefined when it may (a new file needs no read). With
	 * `callId`, an allowed call is held as running until `ended`: a write beside another change of the
	 * same file (calls in one batch all pass the check before any runs) would undo it, so it is refused.
	 * Edits beside edits run one after another on the current text, as Pi queues them.
	 */
	check(path: string, tool: "edit" | "write", callId?: string): string | undefined {
		const current = versionOf(path);
		const key = current?.key ?? path;
		for (const run of this.running.values()) {
			if (run.key === key && (tool === "write" || run.tool === "write")) return guardTexts.changed(path);
		}
		const reason = this.stale(current, path, tool);
		if (!reason && callId !== undefined) this.running.set(callId, { key, tool });
		return reason;
	}

	/** An edit or write let through by `check` has ended; with no id, every one (the turn ended). */
	ended(callId?: string): void {
		if (callId === undefined) this.running.clear();
		else this.running.delete(callId);
	}

	private stale(current: { key: string; version: string } | undefined, path: string, tool: "edit" | "write"): string | undefined {
		if (!current) return undefined;
		const seen = this.seen.get(current.key);
		if (seen === undefined) return guardTexts.notRead(path, tool);
		if (seen !== current.version) return guardTexts.changed(path);
		return undefined;
	}
}

const TOOLS = new Set(["read", "edit", "write"]);

export default function (pi: ExtensionAPI) {
	const versions = new FileVersions();
	const pathOf = (input: Record<string, unknown>, cwd: string) => (typeof input.path === "string" ? resolveToolPath(input.path, cwd) : undefined);

	// A read's version is taken before it runs: a change while it ran (a sibling bash call, another
	// agent) is one the model did not see, so the next edit must be refused.
	const before = new Map<string, string | undefined>();

	pi.on("tool_call", (event, ctx) => {
		const path = pathOf(event.input as Record<string, unknown>, ctx.cwd);
		if (!path) return;
		if (event.toolName === "read") before.set(event.toolCallId, versionOf(path)?.version);
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const reason = versions.check(path, event.toolName, event.toolCallId);
		if (reason) return { block: true, reason };
	});

	// A compaction replaces the reads with a summary, and /tree can move to before them: the model no
	// longer has the files' text, so it reads them again before it changes them.
	pi.on("session_compact", () => versions.clear());
	pi.on("session_tree", () => versions.clear());
	// Every call of a turn has ended with it, also one a later handler blocked, which has no result here.
	pi.on("turn_end", () => versions.ended());

	pi.on("tool_result", (event, ctx) => {
		const start = before.get(event.toolCallId);
		before.delete(event.toolCallId);
		versions.ended(event.toolCallId);
		if (event.isError || !TOOLS.has(event.toolName)) return;
		const path = pathOf(event.input, ctx.cwd);
		if (!path) return;
		if (event.toolName === "read") versions.sawRead(path, start);
		else versions.saw(path);
	});
}
