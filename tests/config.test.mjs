import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import lockfile from "proper-lockfile";
import { applyConfig } from "../scripts/apply-config.mjs";
import { applyLeaves, restoreLeaves, substitute, templateLeaves } from "../scripts/lib/config.mjs";

describe("leaf helpers", () => {
	test("objects are walked; scalars and arrays are leaves; $default marks set-if-absent", () => {
		const leaves = templateLeaves({ a: { b: 1, c: [1, 2] }, d: { $default: "x" } });
		assert.deepEqual(leaves, [
			{ path: ["a", "b"], value: 1, onlyIfAbsent: false },
			{ path: ["a", "c"], value: [1, 2], onlyIfAbsent: false },
			{ path: ["d"], value: "x", onlyIfAbsent: true },
		]);
	});

	test("substitute replaces known variables and rejects unknown ones", () => {
		assert.deepEqual(substitute({ args: ["${MYPI}/x"] }, { MYPI: "/p" }), { args: ["/p/x"] });
		assert.throws(() => substitute("${NOPE}", {}), /unknown template variable/);
	});

	test("apply records prior values once, is idempotent, and restore undoes it", () => {
		const document = { keep: true, a: { b: "user" } };
		const prior = {};
		const template = { a: { b: "mypi", c: 2 }, d: { $default: "x" } };
		assert.equal(applyLeaves(document, template, prior).length, 3);
		assert.deepEqual(document, { keep: true, a: { b: "mypi", c: 2 }, d: "x" });
		assert.equal(applyLeaves(document, template, prior).length, 0);

		document.d = "user-changed";
		assert.equal(applyLeaves(document, template, prior).length, 0, "a $default leaf the user changed is left alone");

		restoreLeaves(document, prior);
		assert.deepEqual(document, { keep: true, a: { b: "user" }, d: "user-changed" }, "a value the user changed after mypi set it is kept");
	});

	test("a leaf dropped from the template is restored to its prior value", () => {
		const document = { a: { b: "user" } };
		const prior = {};
		applyLeaves(document, { a: { b: "mypi", c: 1 } }, prior);
		applyLeaves(document, { a: { c: 1 } }, prior);
		assert.deepEqual(document, { a: { b: "user", c: 1 } });
		assert.deepEqual(Object.keys(prior), [JSON.stringify(["a", "c"])]);
	});

	test("a non-object parent is refused, not replaced", () => {
		assert.throws(() => applyLeaves({ a: "scalar" }, { a: { b: 1 } }, {}), /a is not an object/);
	});
});

describe("applyConfig on an agent dir", () => {
	let root, agentDir, env, mypi, fixture;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "mypi-config-"));
		agentDir = join(root, "agent");
		mkdirSync(agentDir);
		env = { PI_CODING_AGENT_DIR: agentDir, XDG_CONFIG_HOME: join(root, "xdg") };
		mypi = join(root, "mypi-current");
		// A mypi checkout whose templates exercise every rule: the real one manages only its package
		// entry in settings.json.
		fixture = join(root, "fixture");
		mkdirSync(join(fixture, "config"), { recursive: true });
		writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "mypi", pi: { extensions: ["./extensions/x.ts"] } }));
		writeFileSync(join(fixture, "config", "settings.json"), "{}");
		writeFileSync(join(fixture, "config", "mcp.json"), JSON.stringify({ mcpServers: { demo: { command: "node", args: ["${MYPI}/server.mjs"], description: "Demo.", exposure: { $default: "deferred" } } } }));
		// A standalone checkout of a package mypi replaced, which it supersedes.
		mkdirSync(join(root, "gws"));
		writeFileSync(join(root, "gws", "package.json"), JSON.stringify({ name: "pi-web-access" }));
		mkdirSync(join(root, "other"));
		writeFileSync(join(root, "other", "package.json"), JSON.stringify({ name: "something-else" }));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function seedUserFiles() {
		// settings.json is a symlink to a dotfiles copy; mcp.json is private.
		const real = join(root, "dotfiles-settings.json");
		writeFileSync(real, JSON.stringify({ defaultModel: "m", packages: ["../gws", "../other"] }, null, 2));
		symlinkSync(real, join(agentDir, "settings.json"));
		const mcp = { mcpServers: { demo: { command: "node", args: ["/old/server.mjs"], exposure: "direct" }, other: { command: "x" } } };
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(mcp, null, 2), { mode: 0o600 });
		return { real, mcp };
	}

	const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

	test("applies managed leaves and keeps everything else", () => {
		const { real } = seedUserFiles();
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });

		const settings = readJson(join(agentDir, "settings.json"));
		assert.equal(settings.defaultModel, "m");
		assert.deepEqual(settings.packages, ["../other", mypi], "superseded package dropped, mypi added");
		assert.ok(lstatSync(join(agentDir, "settings.json")).isSymbolicLink(), "symlink kept");
		assert.equal(readJson(real).defaultModel, "m", "written through to the real file");

		const mcp = readJson(join(agentDir, "mcp.json"));
		assert.deepEqual(mcp.mcpServers.demo.args, [`${mypi}/server.mjs`]);
		assert.equal(mcp.mcpServers.demo.exposure, "direct", "an existing exposure is the user's");
		assert.deepEqual(mcp.mcpServers.other, { command: "x" });
		assert.equal(statSync(join(agentDir, "mcp.json")).mode & 0o777, 0o600, "mode kept");

		const backups = readdirSync(join(agentDir, ".mypi", "backups"));
		assert.equal(backups.length, 1);
		const saved = readdirSync(join(agentDir, ".mypi", "backups", backups[0])).sort();
		assert.deepEqual(saved, ["mcp.json", "settings.json"], "only files that existed are backed up");
	});

	test("a second run changes nothing", () => {
		seedUserFiles();
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		assert.deepEqual(applyConfig({ mypiPath: mypi, repoDir: fixture, env }), []);
	});

	test("uninstall restores the user's files", () => {
		const { mcp } = seedUserFiles();
		const before = readJson(join(agentDir, "settings.json"));
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		applyConfig({ mypiPath: mypi, repoDir: fixture, env, uninstall: true });

		assert.deepEqual(readJson(join(agentDir, "settings.json")), before);
		assert.deepEqual(readJson(join(agentDir, "mcp.json")), mcp);
		assert.throws(() => statSync(join(agentDir, ".mypi", "state.json")));
	});

	test("a standalone install of a package mypi replaced is superseded; other packages, the Google one included, are kept", () => {
		const packages = ["npm:pi-web-access@0.40.0", { source: "npm:pi-google-workspace" }, "npm:pi-unrelated", "git:github.com/x/y"];
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages }));
		// The real checkout: mypi bundles no outside package, so only what it replaced is superseded.
		applyConfig({ mypiPath: mypi, env });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, [{ source: "npm:pi-google-workspace" }, "npm:pi-unrelated", "git:github.com/x/y", mypi]);
		assert.deepEqual(readdirSync(agentDir).filter((name) => name.endsWith(".json")), ["settings.json"], "the real checkout manages settings.json only");
		applyConfig({ mypiPath: mypi, env, uninstall: true });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, packages);
	});

	test("a file whose template a later release dropped is given back on the next install", () => {
		const { mcp } = seedUserFiles();
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		assert.notDeepEqual(readJson(join(agentDir, "mcp.json")), mcp);
		rmSync(join(fixture, "config", "mcp.json"));
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		assert.deepEqual(readJson(join(agentDir, "mcp.json")), mcp, "the user's values are back");
		const state = readJson(join(agentDir, ".mypi", "state.json"));
		assert.equal(state.paths.mcp, undefined);
		assert.equal(state.leaves.mcp, undefined);
		applyConfig({ mypiPath: mypi, repoDir: fixture, env, uninstall: true });
		assert.deepEqual(readJson(join(agentDir, "mcp.json")), mcp);
	});

	test("a retired file mypi created is removed", () => {
		writeFileSync(join(agentDir, "settings.json"), "{}");
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		rmSync(join(fixture, "config", "mcp.json"));
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		assert.throws(() => statSync(join(agentDir, "mcp.json")));
	});

	test("a new mypi path replaces the old entry", () => {
		seedUserFiles();
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		applyConfig({ mypiPath: join(root, "elsewhere"), repoDir: fixture, env });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, ["../other", join(root, "elsewhere")]);
	});

	test("dry run writes nothing", () => {
		seedUserFiles();
		const report = applyConfig({ mypiPath: mypi, repoDir: fixture, env, dryRun: true });
		assert.ok(report.length > 0);
		assert.throws(() => statSync(join(agentDir, ".mypi")));
	});

	test("an unparsable file stops the run before any file is written", () => {
		const { real } = seedUserFiles();
		const settingsBefore = readFileSync(real, "utf8");
		writeFileSync(join(agentDir, "mcp.json"), "{ not json");
		assert.throws(() => applyConfig({ mypiPath: mypi, repoDir: fixture, env }), /mcp\.json/);
		assert.equal(readFileSync(real, "utf8"), settingsBefore);
		assert.throws(() => statSync(join(agentDir, ".mypi", "state.json")));
	});

	test("fix-then-rerun after a failure still uninstalls back to the original", () => {
		const { real } = seedUserFiles();
		const settingsBefore = readJson(real);
		const mcpBefore = readFileSync(join(agentDir, "mcp.json"), "utf8");
		writeFileSync(join(agentDir, "mcp.json"), "{ not json");
		assert.throws(() => applyConfig({ mypiPath: mypi, repoDir: fixture, env }));
		writeFileSync(join(agentDir, "mcp.json"), mcpBefore, { mode: 0o600 });
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		applyConfig({ mypiPath: mypi, repoDir: fixture, env, uninstall: true });
		assert.deepEqual(readJson(real), settingsBefore);
		assert.equal(readFileSync(join(agentDir, "mcp.json"), "utf8").trim(), mcpBefore.trim());
	});

	test("a file mypi creates is private, its paths are recorded, and uninstall removes it", () => {
		writeFileSync(join(agentDir, "settings.json"), "{}");
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		assert.equal(statSync(join(agentDir, "mcp.json")).mode & 0o777, 0o600, "new files are private");
		assert.equal(readJson(join(agentDir, ".mypi", "state.json")).paths.mcp, join(agentDir, "mcp.json"));
		applyConfig({ mypiPath: mypi, repoDir: fixture, env, uninstall: true });
		assert.throws(() => statSync(join(agentDir, "mcp.json")), "a file mypi created is removed");
	});

	test("a value the user changes after install survives uninstall", () => {
		seedUserFiles();
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		const path = join(agentDir, "mcp.json");
		const mcp = readJson(path);
		mcp.mcpServers.demo.description = "mine";
		writeFileSync(path, JSON.stringify(mcp));
		applyConfig({ mypiPath: mypi, repoDir: fixture, env, uninstall: true });
		assert.equal(readJson(path).mcpServers.demo.description, "mine");
	});

	test("only packages the manifest loads are superseded", () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-intercom"] }));
		applyConfig({ mypiPath: mypi, repoDir: fixture, env });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, ["npm:pi-intercom", mypi]);
	});

	test("waits for Pi's settings lock and gives up if it is never released", () => {
		seedUserFiles();
		const release = lockfile.lockSync(join(agentDir, "settings.json"), { realpath: false });
		try {
			assert.throws(() => applyConfig({ mypiPath: mypi, repoDir: fixture, env }), (error) => error.code === "ELOCKED");
		} finally {
			release();
		}
	});
});
