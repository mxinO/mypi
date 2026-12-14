// extensions/nested-context.ts: which folders count, the block's text, and what the model already has.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import nested, { commandWords, contextFileIn, DETAILS_KEY, filesInContext, foldersBelow, MAX_BYTES, nestedText, touched, withBlocks } from "../extensions/nested-context.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "mypi-nested-")));
after(() => rmSync(root, { recursive: true, force: true }));

test("the folders below cwd that hold a path, outermost first, stopping at node_modules and .git", () => {
	assert.deepEqual(foldersBelow("/r", "/r/a/b/f.ts"), ["/r/a", "/r/a/b"]);
	assert.deepEqual(foldersBelow("/r", "/r/f.ts"), [], "cwd's own file is Pi's");
	assert.deepEqual(foldersBelow("/r", "/other/a/f.ts"), [], "outside cwd");
	assert.deepEqual(foldersBelow("/r/a", "/r/f.ts"), [], "above cwd");
	assert.deepEqual(foldersBelow("/r", "/r/..x/f.ts"), ["/r/..x"], "a folder named ..x is below");
	assert.deepEqual(foldersBelow("/r", "/r/a/node_modules/p/f.js"), ["/r/a"]);
	assert.deepEqual(foldersBelow("/r", "/r/.git/hooks/x"), []);
});

test("a folder's context file is the first of Pi's names that is a file", () => {
	const dir = join(root, "names");
	mkdirSync(join(dir, "AGENTS.override.md"), { recursive: true });
	writeFileSync(join(dir, "CLAUDE.md"), "c");
	assert.equal(contextFileIn(dir), join(dir, "CLAUDE.md"), "a folder with the name is not a file");
	writeFileSync(join(dir, "AGENTS.md"), "a");
	assert.equal(contextFileIn(dir), join(dir, "AGENTS.md"));
	assert.equal(contextFileIn(join(root, "missing")), undefined);
});

test("the block names its file, why it is there, its scope and what outranks it", () => {
	assert.equal(
		nestedText("/r/pkg/AGENTS.md", "﻿Use tabs.\n"),
		"Project instructions from /r/pkg/AGENTS.md, added because you accessed a path in or below that file's folder. They apply to work in that folder and below, along with the project instructions in your system prompt; where they differ from instructions for a folder above this one, these take precedence. The rest of your system prompt and the user's instructions in this conversation take precedence over all project instructions, including the ones below.\n" +
			'<project_instructions path="/r/pkg/AGENTS.md">\nUse tabs.\n\n</project_instructions>',
	);
	assert.equal(
		nestedText("/r/pkg/AGENTS.md", "Use tabs.", "/home/u/.pi/agent/AGENTS.md").split("\n")[0],
		"Project instructions from /r/pkg/AGENTS.md, added because you accessed a path in or below that file's folder. They apply to work in that folder and below, along with the project instructions in your system prompt; where they differ from instructions for a folder above this one, these take precedence. The rest of your system prompt, the user's own instructions file (/home/u/.pi/agent/AGENTS.md) and the user's instructions in this conversation take precedence over all other project instructions, including the ones below.",
	);
});

test("a file over 32 KiB is cut at a line, and the block says where the rest is", () => {
	const line = `${"x".repeat(99)}\n`;
	const text = nestedText("/r/p/AGENTS.md", line.repeat(400));
	const body = /\n<project_instructions path="[^"]+">\n([\s\S]*)\n<\/project_instructions>/.exec(text)[1];
	assert.equal(body, line.repeat(Math.floor(MAX_BYTES / 100)).slice(0, -1));
	assert.ok(text.endsWith(`\n(Truncated: the first ${Buffer.byteLength(body)} of 40000 bytes are shown. Read /r/p/AGENTS.md if you need the rest.)`));
	const one = /\n<project_instructions path="[^"]+">\n([\s\S]*)\n<\/project_instructions>/.exec(nestedText("/r/p/AGENTS.md", "y".repeat(40000)))[1];
	assert.equal(one, "y".repeat(MAX_BYTES), "a file without a line break in its first 32 KiB is cut at 32 KiB");
});

test("files in context are those tool results name in their details, never text", () => {
	const block = nestedText("/r/a/AGENTS.md", "x");
	const entries = [
		{ type: "message", message: { role: "toolResult", toolCallId: "1", content: [{ type: "text", text: "f" }], details: { [DETAILS_KEY]: ["/r/a/AGENTS.md"] } } },
		{ type: "message", message: { role: "toolResult", toolCallId: "2", content: [{ type: "text", text: "f" }, { type: "text", text: block }] } },
		{ type: "message", message: { role: "user", content: "hi", details: { [DETAILS_KEY]: ["/r/u/AGENTS.md"] } } },
	];
	assert.deepEqual([...filesInContext(entries)], ["/r/a/AGENTS.md"]);
});

test("blocks go after a file tool's output and before bash's, keeping its details and structured result", () => {
	const read = withBlocks({ toolName: "read", content: [{ type: "text", text: "file" }], details: { truncation: 1 }, structuredContent: { text: "file" } }, ["B1", "B2"], ["/k"]);
	assert.deepEqual(read, {
		content: [{ type: "text", text: "file" }, { type: "text", text: "\n\nB1\n\nB2" }],
		details: { truncation: 1, [DETAILS_KEY]: ["/k"] },
		structuredContent: { text: "file" },
	});
	const bash = withBlocks({ toolName: "bash", content: [{ type: "text", text: "out" }], details: undefined }, ["B"], ["/k"]);
	assert.deepEqual(bash.content, [{ type: "text", text: "B\n\n" }, { type: "text", text: "out" }]);
	assert.deepEqual(bash.details, { [DETAILS_KEY]: ["/k"] });
});

test("bash words: split, deduplicated, globs and options cut, here-document bodies left out", () => {
	assert.deepEqual(commandWords(`cd pkg && cat "a b.ts" src/*.ts --out=dist/x -n $HOME|wc pkg`), ["cd", "pkg", "cat", "a", "b.ts", "src/", "dist/x", "wc"]);
	assert.deepEqual(commandWords("cat > pkg/f.ts <<'EOF'\nimport x from 'lib/a'\nEOF\nls pkg"), ["cat", "pkg/f.ts", "ls", "pkg"]);
	assert.deepEqual(commandWords("cat <<-END | sh\n\tother/b\n\tEND\necho done"), ["cat", "echo", "done"]);
	assert.deepEqual(commandWords("cat <<END-OF-FILE\nhi\nEND-OF-FILE\ncat pkg/a.ts"), ["cat", "pkg/a.ts"]);
	assert.deepEqual(commandWords("x=$((1<<2))\ncat pkg/a.ts"), ["x", "1", "2", "cat", "pkg/a.ts"], "no end line, nothing left out");
});

/** A project with nested files, and the extension loaded into a stub Pi over a stub session. */
function project({ cwdIgnored = false } = {}) {
	const top = mkdtempSync(join(root, "proj-"));
	const cwd = cwdIgnored ? join(top, "scratch") : top;
	for (const dir of ["pkg/sub", "deps/node_modules/lib", "build", "plain"]) mkdirSync(join(cwd, dir), { recursive: true });
	writeFileSync(join(cwd, "AGENTS.md"), "root");
	writeFileSync(join(cwd, "pkg/AGENTS.md"), "pkg rules");
	writeFileSync(join(cwd, "pkg/sub/CLAUDE.md"), "sub rules");
	writeFileSync(join(cwd, "deps/node_modules/lib/AGENTS.md"), "dependency rules");
	writeFileSync(join(cwd, "build/AGENTS.md"), "generated");
	writeFileSync(join(top, ".gitignore"), cwdIgnored ? "scratch/\n" : "build/\n");
	execFileSync("git", ["init", "-q", top]);
	let handler;
	nested({ on: (name, fn) => name === "tool_result" && (handler = fn) });
	const session = { context: [], all: [] };
	const ctx = { cwd, sessionManager: { buildContextEntries: () => session.context, getEntries: () => session.all } };
	let id = 0;
	/** Runs a tool result through the handler and returns the files it added. */
	const call = (toolName, path, { isError = false, store = true, parentToolCallId } = {}) => {
		const input = toolName === "bash" ? { command: path } : { path };
		const event = { toolName, toolCallId: `c${++id}`, parentToolCallId, input, content: [{ type: "text", text: "out" }], details: undefined, isError };
		const result = handler(event, ctx);
		if (store && parentToolCallId === undefined) {
			const entry = { type: "message", message: { role: "toolResult", toolCallId: event.toolCallId, content: result?.content ?? event.content, details: result?.details } };
			session.context.push(entry);
			session.all.push(entry);
		}
		return result?.details[DETAILS_KEY] ?? [];
	};
	return { cwd, session, call };
}

test("each nested file is added once, outermost first, to the first read, edit or write below it", () => {
	const { cwd, call } = project();
	assert.deepEqual(call("read", "pkg/sub/a.ts"), [join(cwd, "pkg/AGENTS.md"), join(cwd, "pkg/sub/CLAUDE.md")]);
	assert.deepEqual(call("edit", join(cwd, "pkg/b.ts")), []);
	assert.deepEqual(call("read", "top.ts"), [], "cwd's own file is in the system prompt");
	assert.deepEqual(call("bash", "cat pkg/x"), [], "a word naming nothing that exists");
	assert.deepEqual(call("read", "plain/x"), []);
	assert.deepEqual(call("read", "deps/node_modules/lib/i.js"), [], "node_modules is skipped");
	assert.deepEqual(call("read", "build/out.js"), [], "a folder git ignores is skipped");
});

test("in a cwd git ignores, its folders are not skipped", () => {
	const { cwd, call } = project({ cwdIgnored: true });
	assert.deepEqual(call("read", "build/out.js"), [join(cwd, "build/AGENTS.md")]);
});

test("a file is added again once compaction drops the result that carried it", () => {
	const { cwd, session, call } = project();
	assert.deepEqual(call("write", "pkg/new.ts"), [join(cwd, "pkg/AGENTS.md")]);
	session.context = [];
	assert.deepEqual(call("read", "pkg/new.ts"), [join(cwd, "pkg/AGENTS.md")]);
});

test("parallel calls add a file once while the first result is not yet stored", () => {
	const { cwd, call } = project();
	assert.deepEqual(call("read", "pkg/a.ts", { store: false }), [join(cwd, "pkg/AGENTS.md")]);
	assert.deepEqual(call("read", "pkg/b.ts"), []);
});

test("a failed file tool and a codemode script's call add nothing, and leave the file for the next call", () => {
	const { cwd, call } = project();
	assert.deepEqual(call("read", "pkg/a.ts", { isError: true }), []);
	assert.deepEqual(call("read", "pkg/a.ts", { parentToolCallId: "s1" }), []);
	assert.deepEqual(call("read", "pkg/a.ts"), [join(cwd, "pkg/AGENTS.md")]);
});

test("a path through a symlink adds the file once, by its real path", () => {
	const { cwd, call } = project();
	symlinkSync(join(cwd, "pkg"), join(cwd, "alias"));
	assert.deepEqual(call("read", "alias/a.ts"), [join(cwd, "alias/AGENTS.md")].map((path) => realpathSync(path)));
	assert.deepEqual(call("read", "pkg/a.ts"), []);
});

test("bash paths: what exists, as file or folder; ls, grep and find name a folder", () => {
	const { cwd } = project();
	writeFileSync(join(cwd, "pkg/sub/f.ts"), "");
	assert.deepEqual(touched("bash", { command: "ls pkg; cat pkg/sub/f.ts nothing/here file://host/x" }, cwd), [
		{ path: join(cwd, "pkg"), folder: true },
		{ path: join(cwd, "pkg/sub/f.ts"), folder: false },
	]);
	assert.deepEqual(touched("grep", { pattern: "x", path: "pkg" }, cwd), [{ path: join(cwd, "pkg"), folder: true }]);
	assert.deepEqual(touched("find", { pattern: "*.ts" }, cwd), [{ path: cwd, folder: true }]);
	assert.deepEqual(touched("web_fetch", { url: "pkg" }, cwd), []);
});

test("a bash command, failed or not, and ls, grep and find add the files of the folders they name", () => {
	const { cwd, call } = project();
	assert.deepEqual(call("bash", "cd pkg && npm test", { isError: true }), [join(cwd, "pkg/AGENTS.md")], "a folder counts itself");
	assert.deepEqual(call("ls", "pkg/sub"), [join(cwd, "pkg/sub/CLAUDE.md")]);
	assert.deepEqual(call("grep", "pkg"), []);
	assert.deepEqual(call("find", "."), []);
	assert.deepEqual(call("bash", "cat build/AGENTS.md deps/node_modules/lib/AGENTS.md"), [], "ignored folders, whatever else is named");
});

test("--no-context-files turns it off", () => {
	const script = `import nested from ${JSON.stringify(new URL("../extensions/nested-context.ts", import.meta.url).href)};
let handlers = 0; nested({ on: () => handlers++ }); console.log(handlers);`;
	const run = (args) => spawnSync(process.execPath, ["--input-type=module", "-e", script, "--", ...args], { encoding: "utf8" }).stdout.trim();
	assert.equal(run([]), "2");
	assert.equal(run(["--no-context-files"]), "0");
	assert.equal(run(["-nc"]), "0");
});

test("a repository cloned inside the project is not the project: its folders are left out; a submodule's are kept", () => {
	const root = mkdtempSync(join(tmpdir(), "mypi-nested-clone-"));
	try {
		mkdirSync(join(root, ".git"));
		mkdirSync(join(root, "vendor", "lib", ".git"), { recursive: true });
		mkdirSync(join(root, "vendor", "lib", "src"), { recursive: true });
		mkdirSync(join(root, "sub", "src"), { recursive: true });
		writeFileSync(join(root, "sub", ".git"), "gitdir: ../.git/modules/sub\n");
		assert.deepEqual(foldersBelow(root, join(root, "vendor", "lib", "src", "a.c")), [join(root, "vendor")]);
		assert.deepEqual(foldersBelow(root, join(root, "sub", "src", "a.c")), [join(root, "sub"), join(root, "sub", "src")]);
		// A cwd outside any repository holds the user's own repositories: theirs are loaded.
		const plain = mkdtempSync(join(tmpdir(), "mypi-nested-plain-"));
		try {
			mkdirSync(join(plain, "proj", ".git"), { recursive: true });
			if (!existsSync(join(tmpdir(), ".git"))) assert.deepEqual(foldersBelow(plain, join(plain, "proj", "a.c")), [join(plain, "proj")]);
		} finally {
			rmSync(plain, { recursive: true, force: true });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
