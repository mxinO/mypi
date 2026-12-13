import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_DIR } from "./helpers/probe.mjs";

const pkg = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8"));

test("every manifest entry is an existing file (Pi silently skips a missing path)", () => {
	for (const type of ["extensions", "skills", "prompts"]) {
		for (const entry of pkg.pi[type] ?? []) {
			const path = join(REPO_DIR, entry);
			assert.ok(existsSync(path), `${type}: ${entry} does not exist`);
			assert.ok(statSync(path).isFile(), `${type}: ${entry} must name a file, not a directory`);
		}
	}
});

test("no second copy of Pi is installed (mypi declares it as a peer)", () => {
	for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "typebox"]) {
		assert.equal(pkg.peerDependencies?.[name], "*", `${name} must be a peer with range "*"`);
		assert.equal(pkg.dependencies[name], undefined, `${name} must not be a dependency`);
	}
	assert.equal(existsSync(join(REPO_DIR, "node_modules", "@earendil-works")), false);
	assert.equal(existsSync(join(REPO_DIR, "node_modules", "typebox")), false);
});

test("dependencies are pinned to exact versions", () => {
	for (const [name, spec] of Object.entries(pkg.dependencies)) {
		assert.match(spec, /^\d+\.\d+\.\d+$/, `${name}@${spec} is not an exact pin`);
	}
});

test("the lockfile matches package.json", () => {
	const lock = JSON.parse(readFileSync(join(REPO_DIR, "package-lock.json"), "utf8"));
	for (const name of Object.keys(pkg.dependencies)) {
		assert.ok(lock.packages[`node_modules/${name}`], `${name} missing from package-lock.json`);
	}
});
