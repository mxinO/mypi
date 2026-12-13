// Claude Code's read-before-edit check: `edit` and `write` refuse an existing file the model has not
// read in this session, or one that changed after it last read or wrote it, so a change made from a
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

const UNICODE_SPACES = /[  -   　﻿]/g;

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
			? `Blocked: ${path} has not been read in this session. Read it with the read tool before you edit it. Do not bypass this check.`
			: `Blocked: ${path} already exists and has not been read in this session. Read it with the read tool before you overwrite it. Do not bypass this check.`,
	changed: (path: string) =>
		`Blocked: ${path} changed since you last read, edited or wrote it (by one of your commands, another agent or the user). Read it again with the read tool, then apply your change to the current contents without undoing the other changes. Do not bypass this check.`,
};

/** The versions a session has seen, and the check `edit` and `write` must pass. */
export class FileVersions {
	private seen = new Map<string, string>();

	/** Records the version of a file the model has just read or written. */
	saw(path: string): void {
		const current = versionOf(path);
		if (current) this.seen.set(current.key, current.version);
	}

	/** Why `tool` may not change `path` now, or undefined when it may (a new file needs no read). */
	check(path: string, tool: "edit" | "write"): string | undefined {
		const current = versionOf(path);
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

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const path = pathOf(event.input as Record<string, unknown>, ctx.cwd);
		const reason = path && versions.check(path, event.toolName);
		if (reason) return { block: true, reason };
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.isError || !TOOLS.has(event.toolName)) return;
		const path = pathOf(event.input, ctx.cwd);
		if (path) versions.saw(path);
	});
}
