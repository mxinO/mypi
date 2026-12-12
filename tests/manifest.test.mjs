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

test("no second copy of Pi is installed (plugins declare it as a peer)", () => {
	assert.equal(existsSync(join(REPO_DIR, "node_modules", "@earendil-works")), false);
	assert.equal(existsSync(join(REPO_DIR, "node_modules", "typebox")), false);
});

test("plugins are pinned to exact versions", () => {
	for (const [name, spec] of Object.entries(pkg.dependencies)) {
		assert.match(spec, /^(\d+\.\d+\.\d+|git\+ssh:\/\/.+#[0-9a-f]{40})$/, `${name}@${spec} is not an exact pin`);
	}
});

test("the lockfile matches package.json", () => {
	const lock = JSON.parse(readFileSync(join(REPO_DIR, "package-lock.json"), "utf8"));
	for (const name of Object.keys(pkg.dependencies)) {
		assert.ok(lock.packages[`node_modules/${name}`], `${name} missing from package-lock.json`);
	}
});

test("every builtin pi-subagents agent except delegate is disabled", async () => {
	const { readdirSync } = await import("node:fs");
	const settings = JSON.parse(readFileSync(join(REPO_DIR, "config", "settings.json"), "utf8"));
	const overrides = settings.subagents.agentOverrides;
	const builtins = readdirSync(join(REPO_DIR, "node_modules", "pi-subagents", "agents"))
		.filter((file) => file.endsWith(".md")).map((file) => file.slice(0, -3));
	for (const agent of builtins) {
		if (agent === "delegate") continue;
		assert.equal(overrides[agent]?.disabled, true, `builtin agent ${agent} (new upstream?) is not disabled in config/settings.json`);
	}
	assert.ok(builtins.includes("delegate"), "the delegate agent mypi relies on still exists");
});
