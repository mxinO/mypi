import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import lockfile from "proper-lockfile";
import { applyConfig, todoConfigPathFor, webSearchPathFor } from "../scripts/apply-config.mjs";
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
	let root, agentDir, env, mypi;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "mypi-config-"));
		agentDir = join(root, "agent");
		mkdirSync(agentDir);
		env = { PI_CODING_AGENT_DIR: agentDir, XDG_CONFIG_HOME: join(root, "xdg") };
		mypi = join(root, "mypi-current");
		// A standalone pi-google-workspace checkout that mypi supersedes.
		mkdirSync(join(root, "gws"));
		writeFileSync(join(root, "gws", "package.json"), JSON.stringify({ name: "pi-google-workspace-local" }));
		mkdirSync(join(root, "other"));
		writeFileSync(join(root, "other", "package.json"), JSON.stringify({ name: "something-else" }));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function seedUserFiles() {
		// settings.json is a symlink to a dotfiles copy; mcp.json is private.
		const real = join(root, "dotfiles-settings.json");
		writeFileSync(real, JSON.stringify({ defaultModel: "m", packages: ["../gws", "../other"] }, null, 2));
		symlinkSync(real, join(agentDir, "settings.json"));
		const mcp = { mcpServers: { google: { command: "node", args: ["/old/server.mjs"], exposure: "direct" }, other: { command: "x" } } };
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(mcp, null, 2), { mode: 0o600 });
		return { real, mcp };
	}

	const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

	test("applies managed leaves and keeps everything else", () => {
		const { real } = seedUserFiles();
		applyConfig({ mypiPath: mypi, env });

		const settings = readJson(join(agentDir, "settings.json"));
		assert.equal(settings.defaultModel, "m");
		assert.deepEqual(settings.packages, ["../other", mypi], "superseded package dropped, mypi added");
		assert.equal(settings.subagents.agentOverrides.scout.disabled, true);
		assert.equal(settings.subagents.agentOverrides.delegate, undefined, "delegate stays enabled");
		assert.ok(lstatSync(join(agentDir, "settings.json")).isSymbolicLink(), "symlink kept");
		assert.equal(readJson(real).defaultModel, "m", "written through to the real file");

		const mcp = readJson(join(agentDir, "mcp.json"));
		assert.deepEqual(mcp.mcpServers.google.args, [`${mypi}/node_modules/pi-google-workspace/server.mjs`]);
		assert.equal(mcp.mcpServers.google.exposure, "direct", "an existing exposure is the user's");
		assert.deepEqual(mcp.mcpServers.other, { command: "x" });
		assert.equal(statSync(join(agentDir, "mcp.json")).mode & 0o777, 0o600, "mode kept");

		assert.equal(readJson(join(agentDir, "web-search.json")).provider, "openai");
		assert.equal(readJson(join(agentDir, "extensions", "subagent", "config.json")).toolActivation, "eager");
		assert.equal(readJson(join(root, "xdg", "rpiv-todo", "config.json")).guidance.promptGuidelines.length, 2);
		assert.equal(statSync(join(agentDir, "web-search.json")).mode & 0o777, 0o600, "new files are private");

		const backups = readdirSync(join(agentDir, ".mypi", "backups"));
		assert.equal(backups.length, 1);
		const saved = readdirSync(join(agentDir, ".mypi", "backups", backups[0])).sort();
		assert.deepEqual(saved, ["mcp.json", "settings.json"], "only files that existed are backed up");
	});

	test("a second run changes nothing", () => {
		seedUserFiles();
		applyConfig({ mypiPath: mypi, env });
		assert.deepEqual(applyConfig({ mypiPath: mypi, env }), []);
	});

	test("uninstall restores the user's files", () => {
		const { mcp } = seedUserFiles();
		const before = readJson(join(agentDir, "settings.json"));
		applyConfig({ mypiPath: mypi, env });
		applyConfig({ mypiPath: mypi, env, uninstall: true });

		assert.deepEqual(readJson(join(agentDir, "settings.json")), before);
		assert.deepEqual(readJson(join(agentDir, "mcp.json")), mcp);
		assert.throws(() => statSync(join(agentDir, "web-search.json")), "a file mypi created is removed");
		assert.throws(() => statSync(join(root, "xdg", "rpiv-todo", "config.json")));
		assert.throws(() => statSync(join(agentDir, "extensions", "subagent", "config.json")));
		assert.throws(() => statSync(join(agentDir, ".mypi", "state.json")));
	});

	test("standalone installs of bundled plugins are superseded, others kept", () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-web-access@0.40.0", { source: "npm:@juicesharp/rpiv-todo" }, "npm:pi-unrelated", "git:github.com/x/y"] }));
		applyConfig({ mypiPath: mypi, env });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, ["npm:pi-unrelated", "git:github.com/x/y", mypi]);
		applyConfig({ mypiPath: mypi, env, uninstall: true });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, ["npm:pi-web-access@0.40.0", { source: "npm:@juicesharp/rpiv-todo" }, "npm:pi-unrelated", "git:github.com/x/y"]);
	});

	test("a new mypi path replaces the old entry", () => {
		seedUserFiles();
		applyConfig({ mypiPath: mypi, env });
		applyConfig({ mypiPath: join(root, "elsewhere"), env });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, ["../other", join(root, "elsewhere")]);
	});

	test("dry run writes nothing", () => {
		seedUserFiles();
		const report = applyConfig({ mypiPath: mypi, env, dryRun: true });
		assert.ok(report.length > 0);
		assert.throws(() => statSync(join(agentDir, "web-search.json")));
		assert.throws(() => statSync(join(agentDir, ".mypi")));
	});

	test("an unparsable file stops the run before any file is written", () => {
		const { real } = seedUserFiles();
		const settingsBefore = readFileSync(real, "utf8");
		writeFileSync(join(agentDir, "mcp.json"), "{ not json");
		assert.throws(() => applyConfig({ mypiPath: mypi, env }), /mcp\.json/);
		assert.equal(readFileSync(real, "utf8"), settingsBefore);
		assert.throws(() => statSync(join(agentDir, "web-search.json")));
		assert.throws(() => statSync(join(agentDir, ".mypi", "state.json")));
	});

	test("fix-then-rerun after a failure still uninstalls back to the original", () => {
		const { real } = seedUserFiles();
		const settingsBefore = readJson(real);
		const mcpBefore = readFileSync(join(agentDir, "mcp.json"), "utf8");
		writeFileSync(join(agentDir, "mcp.json"), "{ not json");
		assert.throws(() => applyConfig({ mypiPath: mypi, env }));
		writeFileSync(join(agentDir, "mcp.json"), mcpBefore, { mode: 0o600 });
		applyConfig({ mypiPath: mypi, env });
		applyConfig({ mypiPath: mypi, env, uninstall: true });
		assert.deepEqual(readJson(real), settingsBefore);
		assert.equal(readFileSync(join(agentDir, "mcp.json"), "utf8").trim(), mcpBefore.trim());
		assert.throws(() => statSync(join(agentDir, "web-search.json")));
	});

	test("uninstall uses the file paths recorded at install", () => {
		const xdg = join(root, "xdg");
		mkdirSync(join(xdg, "pi"), { recursive: true });
		writeFileSync(join(xdg, "pi", "web-search.json"), "{}");
		// pi-web-access prefers PI_CODING_AGENT_DIR; record where install wrote, then uninstall
		// from an environment that would resolve elsewhere.
		applyConfig({ mypiPath: mypi, env });
		const state = readJson(join(agentDir, ".mypi", "state.json"));
		assert.equal(state.paths.webSearch, join(agentDir, "web-search.json"));
	});

	test("a value the user changes after install survives uninstall", () => {
		seedUserFiles();
		applyConfig({ mypiPath: mypi, env });
		const path = join(agentDir, "web-search.json");
		writeFileSync(path, JSON.stringify({ ...readJson(path), openaiSearchModel: "mine" }));
		applyConfig({ mypiPath: mypi, env, uninstall: true });
		assert.deepEqual(readJson(path), { openaiSearchModel: "mine" });
	});

	test("only packages the manifest loads are superseded", () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@juicesharp/rpiv-i18n"] }));
		applyConfig({ mypiPath: mypi, env });
		assert.deepEqual(readJson(join(agentDir, "settings.json")).packages, ["npm:@juicesharp/rpiv-i18n", mypi]);
	});

	test("waits for Pi's settings lock and gives up if it is never released", () => {
		seedUserFiles();
		const release = lockfile.lockSync(join(agentDir, "settings.json"), { realpath: false });
		try {
			assert.throws(() => applyConfig({ mypiPath: mypi, env }), (error) => error.code === "ELOCKED");
		} finally {
			release();
		}
	});

	test("web-search.json is found where pi-web-access looks", () => {
		const home = join(root, "home");
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		assert.equal(webSearchPathFor({}, home), join(home, ".pi", "agent", "web-search.json"));
		writeFileSync(join(home, ".pi", "web-search.json"), "{}");
		assert.equal(webSearchPathFor({}, home), join(home, ".pi", "web-search.json"), "legacy location when only it exists");
		assert.equal(webSearchPathFor({ XDG_CONFIG_HOME: join(root, "xdg") }, home), join(home, ".pi", "web-search.json"));
		mkdirSync(join(root, "xdg", "pi"), { recursive: true });
		writeFileSync(join(root, "xdg", "pi", "web-search.json"), "{}");
		assert.equal(webSearchPathFor({ XDG_CONFIG_HOME: join(root, "xdg") }, home), join(root, "xdg", "pi", "web-search.json"));
		assert.equal(webSearchPathFor({ PI_CODING_AGENT_DIR: "/a" }, home), "/a/web-search.json");
		assert.equal(todoConfigPathFor({}, home), join(home, ".config", "rpiv-todo", "config.json"));
		assert.equal(todoConfigPathFor({ XDG_CONFIG_HOME: "/x" }, home), "/x/rpiv-todo/config.json");
		assert.equal(todoConfigPathFor({ XDG_CONFIG_HOME: "relative" }, home), join(home, ".config", "rpiv-todo", "config.json"), "relative XDG ignored");
		assert.equal(todoConfigPathFor({ XDG_CONFIG_HOME: "~/xdg" }, home), join(home, "xdg", "rpiv-todo", "config.json"), "~ expanded");
		mkdirSync(join(home, ".config", "rpiv-todo"), { recursive: true });
		writeFileSync(join(home, ".config", "rpiv-todo", "config.json"), "{}");
		assert.equal(todoConfigPathFor({ XDG_CONFIG_HOME: "/x" }, home), join(home, ".config", "rpiv-todo", "config.json"), "legacy file still read when the XDG one is absent");
	});
});
