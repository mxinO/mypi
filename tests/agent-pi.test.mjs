// Subagents through Pi itself, driven by a scripted model (tests/helpers/fake-model.mjs): what a
// child is given, how a stop reaches it, its worktree, and a print-mode run that is signalled.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeModel } from "./helpers/fake-model.mjs";
import { makeAgentDir, REPO_DIR, startMypi, testEnv } from "./helpers/probe.mjs";

const cleanups = [];
after(async () => {
	for (const cleanup of cleanups.reverse()) await cleanup();
});

const fixture = (name) => join(REPO_DIR, "tests", "fixtures", name);
const until = async (check, what, ms = 20_000) => {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
	assert.ok(check(), what);
};

/** A parent and a child, each following its own script; the child's first message contains `marker`. */
async function scripted(marker, parent, child) {
	const isChild = (request) => JSON.stringify(request.messages.find((message) => message.role === "user")?.content ?? "").includes(marker);
	const seen = { parent: [], child: [] };
	const route = (request) => {
		const who = isChild(request) ? "child" : "parent";
		seen[who].push(request);
		return (who === "child" ? child : parent)[seen[who].length - 1]?.() ?? { text: "ok" };
	};
	const model = await fakeModel(Array.from({ length: 30 }, () => route));
	const agent = makeAgentDir();
	model.install(agent);
	cleanups.push(model.close, () => agent.cleanup());
	return { model, agent, seen };
}

const ends = (pi) => pi.events.filter((event) => event.type === "agent_end").length;
const names = (request) => request.tools.map((tool) => tool.function?.name ?? tool.name);
const said = (requests, text) => requests.some((request) => JSON.stringify(request.messages).includes(text));

test("a print-mode run waiting for a subagent ends on SIGTERM, through Pi's shutdown", async () => {
	const { agent, seen } = await scripted(
		"CHILD-TERM",
		[() => ({ tool: "agent", args: { description: "sleeper", prompt: "CHILD-TERM: sleep." } }), () => ({ text: "started" })],
		[() => ({ tool: "bash", args: { command: "sleep 60" } })],
	);
	mkdirSync(join(agent.root, "sessions"), { recursive: true });
	const pi = spawn("pi", ["--no-extensions", "--no-mcp", "-e", REPO_DIR, "--session-dir", join(agent.root, "sessions"), "-p", "go"], {
		cwd: agent.root,
		env: testEnv(agent.env),
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	pi.stderr.on("data", (chunk) => (stderr += chunk));
	const exited = new Promise((done) => pi.on("exit", done));
	cleanups.push(() => pi.kill("SIGKILL"));
	await until(() => seen.child.length >= 1 && seen.parent.length >= 2, `the child is running and the parent answered; stderr: ${stderr.slice(-1000)}`, 60_000);
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	const started = Date.now();
	pi.kill("SIGTERM");
	const ended = await Promise.race([exited.then(() => true), new Promise((done) => setTimeout(() => done(false), 15_000))]);
	assert.ok(ended, `still running ${Date.now() - started} ms after SIGTERM; stderr: ${stderr.slice(-1000)}`);
	// Pi's signal handler exits with 143 once the session is disposed. A wait that never ends leaves
	// that disposal hanging: the process then stays, or exits 0 only because nothing else is left.
	assert.equal(pi.exitCode, 143, stderr.slice(-1000));
});

/** A repository with one commit, and the path mypi gives the worktree of the session's subagent `id`. */
function repo(agent) {
	const dir = join(agent.root, "repo");
	mkdirSync(dir);
	const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" }).trim();
	git("init", "-q");
	writeFileSync(join(dir, "file.txt"), "one\n");
	git("add", ".");
	git("commit", "-qm", "first");
	return { dir, git, tree: (session, id) => join(dir, ".git", "mypi-worktrees", `${session}-${id}`) };
}

test("a subagent whose worktree path is taken fails to start and leaves that worktree alone", async () => {
	const { agent, seen } = await scripted(
		"CHILD-TAKEN",
		[() => ({ tool: "agent", args: { description: "taken", prompt: "CHILD-TAKEN: look.", isolation: "worktree" } }), () => ({ text: "started" })],
		[() => ({ text: "looked" })],
	);
	const { dir, git, tree } = repo(agent);
	const pi = startMypi({ agent, cwd: dir });
	cleanups.push(() => pi.close());
	const state = await pi.request({ type: "get_state" }, 60_000);
	// Another session's clean worktree at HEAD, where this one's a1 would go.
	const taken = tree(state.sessionId, "a1");
	git("worktree", "add", "-q", "-b", "someone-else", taken);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "could not start"), "the start failed");
	assert.ok(existsSync(join(taken, "file.txt")), "the other worktree was removed");
	assert.match(git("branch", "--list", "someone-else"), /someone-else/);
	assert.equal(seen.child.length, 0);
});

test("an unchanged worktree is removed, but not a branch the subagent moved", async () => {
	const { agent, seen } = await scripted(
		"CHILD-TREE",
		[
			() => ({ tool: "agent", args: { description: "clean", prompt: "CHILD-TREE clean: look.", isolation: "worktree" } }),
			() => ({ text: "started" }),
			// The first report's run.
			() => ({ tool: "agent", args: { description: "moved", prompt: "CHILD-TREE moved: commit.", isolation: "worktree" } }),
			() => ({ text: "started again" }),
		],
		[
			() => ({ text: "looked" }),
			// The branch gets a commit, and the worktree goes back to the base, detached.
			() => ({ tool: "bash", args: { command: "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m kept && git checkout -q --detach HEAD~1" } }),
			() => ({ text: "committed" }),
		],
	);
	const { dir, git, tree } = repo(agent);
	const pi = startMypi({ agent, cwd: dir });
	cleanups.push(() => pi.close());
	const state = await pi.request({ type: "get_state" }, 60_000);
	await pi.prompt("go", 60_000);
	await until(() => said(seen.parent, "Subagent a1 (clean) finished"), "the clean child reported");
	assert.ok(!existsSync(tree(state.sessionId, "a1")), "the unchanged worktree is removed");
	assert.equal(git("branch", "--list", `mypi/agent-${state.sessionId}-a1`), "");

	await until(() => said(seen.parent, "Subagent a2 (moved) finished"), "the moved child reported");
	const branch = `mypi/agent-${state.sessionId}-a2`;
	assert.equal(git("log", "-1", "--format=%s", branch), "kept", "the moved branch was deleted");
	assert.ok(said(seen.parent, `on branch ${branch}`), "the kept branch is reported");
});
