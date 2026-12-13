// extensions/shell-snapshot.ts: the login shell's functions, captured once and loaded before commands.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { quote, snapshotFunctions, withFunctions } from "../extensions/shell-snapshot.ts";

const root = mkdtempSync(join(tmpdir(), "mypi-snapshot-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** A home whose bash startup files are `rc`, and the env that uses it. */
function home(name, rc) {
	const dir = join(root, name);
	execFileSync("mkdir", ["-p", dir]);
	writeFileSync(join(dir, ".bashrc"), rc);
	writeFileSync(join(dir, ".bash_profile"), ". ~/.bashrc\n");
	return { dir, env: { PATH: process.env.PATH, HOME: dir, TERM: "dumb" } };
}

// stdin closed: on a pipe (a socket in Node) bash takes itself for an ssh login and reads ~/.bashrc.
const bash = (load, command, env) => execFileSync("bash", ["-c", `${load}\n${command}`], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("functions from the login shell run in commands; aliases do not come along", async () => {
	const { dir, env } = home("plain", "echo noise from rc\nprobe() { echo \"probe $1\"; }\nhelper_() { echo helped; }\nuses() { helper_; }\nalias ls='echo aliased'\n");
	const file = join(dir, "functions.sh");
	const load = await snapshotFunctions("/bin/bash", file, { env });
	assert.equal(load, `. ${quote(file)}`);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.doesNotMatch(readFileSync(file, "utf8"), /noise from rc|aliased/);
	assert.equal(bash(load, "probe ok; uses", env), "probe ok\nhelped\n");
	assert.equal(bash(load, "type -t ls", env), "file\n");
	assert.equal(bash(load, "shopt -q extglob && echo on || echo off", env), "off\n", "extglob is on only while loading");
});

test("extended patterns in captured functions load (bash-completion prints them)", async () => {
	const { dir, env } = home("extglob", "shopt -s extglob\nglobby() { case $1 in --!(no-*)dir*) echo match;; *) echo other;; esac; }\n");
	const load = await snapshotFunctions("/bin/bash", join(dir, "functions.sh"), { env });
	assert.ok(load, "the snapshot loads");
	assert.equal(bash(load, "globby --no-dir; globby --dir", env), "other\nother\n");
});


test("no snapshot when the shell is not bash, or its startup does not finish", async () => {
	const { dir, env } = home("slow", "sleep 30\nprobe() { :; }\n");
	assert.equal(await snapshotFunctions("/bin/sh", join(dir, "f.sh"), { env }), undefined);
	const started = Date.now();
	assert.equal(await snapshotFunctions("/bin/bash", join(dir, "f.sh"), { env, seconds: 1 }), undefined);
	assert.ok(Date.now() - started < 5000, "the capture gave up at its limit");
});

test("no snapshot when startup replaces the shell or fails", async () => {
	const replaced = home("replaced", "exec sh -c 'echo not bash'\n");
	assert.equal(await snapshotFunctions("/bin/bash", join(replaced.dir, "f.sh"), { env: replaced.env }), undefined);
	const failed = home("failed", "exit 3\n");
	assert.equal(await snapshotFunctions("/bin/bash", join(failed.dir, "f.sh"), { env: failed.env }), undefined);
});

test("the snapshot comes before the user's own prefix", () => {
	assert.equal(withFunctions(undefined, undefined), undefined);
	assert.equal(withFunctions(undefined, "set -e"), "set -e");
	assert.equal(withFunctions(". 'f'", undefined), ". 'f'");
	assert.equal(withFunctions(". 'f'", "set -e"), ". 'f'\nset -e");
	assert.equal(quote("it's"), `'it'\\''s'`);
});
