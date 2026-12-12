#!/usr/bin/env node
// Applies mypi's managed configuration leaves to Pi's agent directory, or undoes them.
//
//   node scripts/apply-config.mjs [--mypi <package path>] [--dry-run] [--uninstall]
//
// See DESIGN.md "Configuration ownership" for the rules.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";
import { applyLeaves, isLocalSource, packageSource, restoreLeaves, substitute } from "./lib/config.mjs";

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BACKUPS_KEPT = 10;
const LOCK_ATTEMPTS = 100;
const LOCK_DELAY_MS = 50;

export function agentDirFor(env) {
	return env.PI_CODING_AGENT_DIR ? resolve(env.PI_CODING_AGENT_DIR) : join(homedir(), ".pi", "agent");
}

/** Where pi-web-access 0.48.0 reads web-search.json (its utils.ts getWebSearchConfigDir). */
export function webSearchPathFor(env, home = homedir()) {
	if (env.PI_CODING_AGENT_DIR) return join(resolve(env.PI_CODING_AGENT_DIR), "web-search.json");
	const legacy = join(home, ".pi", "web-search.json");
	if (env.XDG_CONFIG_HOME) {
		const xdg = join(env.XDG_CONFIG_HOME, "pi", "web-search.json");
		if (existsSync(xdg)) return xdg;
		return existsSync(legacy) ? legacy : xdg;
	}
	const agent = join(home, ".pi", "agent", "web-search.json");
	if (existsSync(agent)) return agent;
	return existsSync(legacy) ? legacy : agent;
}

/**
 * Where @juicesharp/rpiv-todo reads its config (rpiv-config's resolveConfigDir): an absolute
 * XDG_CONFIG_HOME (after ~ expansion), else ~/.config; with XDG set, a legacy ~/.config file is
 * still read when the XDG one is absent, so that file is the one to edit.
 */
export function todoConfigPathFor(env, home = homedir()) {
	const legacy = join(home, ".config", "rpiv-todo", "config.json");
	const raw = env.XDG_CONFIG_HOME?.trim();
	const xdg = raw ? raw.replace(/^~(?=$|\/)/, home) : undefined;
	if (!xdg || !isAbsolute(xdg)) return legacy;
	const path = join(xdg, "rpiv-todo", "config.json");
	return !existsSync(path) && existsSync(legacy) ? legacy : path;
}

function managedFiles(env, agentDir) {
	return [
		{ name: "settings", path: join(agentDir, "settings.json"), template: "settings.json", locked: true },
		{ name: "subagent", path: join(agentDir, "extensions", "subagent", "config.json"), template: "subagent.json" },
		{ name: "webSearch", path: webSearchPathFor(env), template: "web-search.json" },
		{ name: "mcp", path: join(agentDir, "mcp.json"), template: "mcp.json" },
		{ name: "todo", path: todoConfigPathFor(env), template: "rpiv-todo.json" },
	];
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Takes the same lock Pi's settings manager takes (proper-lockfile on the unresolved path). */
function lockSettings(path) {
	mkdirSync(dirname(path), { recursive: true });
	for (let attempt = 1; ; attempt++) {
		try {
			return lockfile.lockSync(path, { realpath: false });
		} catch (error) {
			if (error?.code !== "ELOCKED" || attempt === LOCK_ATTEMPTS) throw error;
			sleep(LOCK_DELAY_MS);
		}
	}
}

/** The real file behind a path (following a symlink), and its current text. */
function readTarget(path) {
	const exists = existsSync(path);
	const target = exists && lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
	const text = exists ? readFileSync(target, "utf8") : undefined;
	return { target, text };
}

function parseJson(text, path) {
	if (text === undefined || text.trim() === "") return {};
	try {
		const value = JSON.parse(text);
		if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not a JSON object");
		return value;
	} catch (error) {
		throw new Error(`${path}: ${error.message}; fix or move it, then run again`);
	}
}

/** Writes via a temp file and rename, keeping the existing mode (0600 for a new file). */
function writeAtomic(target, text) {
	mkdirSync(dirname(target), { recursive: true });
	const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
	const temp = `${target}.mypi-${process.pid}.tmp`;
	writeFileSync(temp, text, { mode });
	chmodSync(temp, mode);
	renameSync(temp, target);
}

const formatJson = (value, previousText) =>
	JSON.stringify(value, null, 2) + (previousText === undefined || previousText.endsWith("\n") ? "\n" : "");

/**
 * The packages whose resources mypi's manifest loads, by dependency key and by their own
 * `package.json` name. A standalone `settings.json` entry for one of them is superseded by mypi's.
 */
export function bundledPackageNames(repoDir) {
	const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"));
	const names = new Set();
	for (const entry of Object.values(pkg.pi ?? {}).flat()) {
		const match = typeof entry === "string" && entry.match(/^\.\/node_modules\/(@[^/]+\/[^/]+|[^/]+)\//);
		if (!match) continue;
		names.add(match[1]);
		const manifest = join(repoDir, "node_modules", match[1], "package.json");
		if (existsSync(manifest)) names.add(JSON.parse(readFileSync(manifest, "utf8")).name);
	}
	return names;
}

/** The package name behind a `packages` source: `npm:name@version`, or a local directory's. */
function packageName(source, agentDir) {
	if (typeof source !== "string") return undefined;
	const npm = source.match(/^npm:(@[^/@]+\/[^@]+|[^@]+)/);
	if (npm) return npm[1];
	if (!isLocalSource(source)) return undefined;
	const dir = isAbsolute(source) ? source : resolve(agentDir, source.replace(/^~(?=\/)/, homedir()));
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
	} catch {
		return undefined;
	}
}

function applyPackages(settings, state, mypiPath, agentDir, bundled) {
	const changes = [];
	state.packages ??= { existed: Object.hasOwn(settings, "packages"), superseded: [] };
	const packages = Array.isArray(settings.packages) ? settings.packages : [];

	for (let index = packages.length - 1; index >= 0; index--) {
		const source = packageSource(packages[index]);
		const isOurs = source === state.packages.entry || source === mypiPath;
		if (isOurs) continue;
		if (bundled.has(packageName(source, agentDir))) {
			state.packages.superseded.push({ index, entry: packages[index] });
			packages.splice(index, 1);
			changes.push({ path: ["packages"], from: source, to: undefined });
		}
	}
	if (state.packages.entry && state.packages.entry !== mypiPath) {
		const old = packages.findIndex((entry) => packageSource(entry) === state.packages.entry);
		if (old >= 0) packages.splice(old, 1);
	}
	if (!packages.some((entry) => packageSource(entry) === mypiPath)) {
		packages.push(mypiPath);
		changes.push({ path: ["packages"], from: undefined, to: mypiPath });
	}
	state.packages.entry = mypiPath;
	settings.packages = packages;
	return changes;
}

function restorePackages(settings, state) {
	const changes = [];
	if (!state.packages) return changes;
	const packages = Array.isArray(settings.packages) ? settings.packages : [];
	const ours = packages.findIndex((entry) => packageSource(entry) === state.packages.entry);
	if (ours >= 0) {
		packages.splice(ours, 1);
		changes.push({ path: ["packages"], from: state.packages.entry, to: undefined });
	}
	for (const { index, entry } of [...state.packages.superseded].sort((a, b) => a.index - b.index)) {
		if (packages.some((existing) => packageSource(existing) === packageSource(entry))) continue;
		packages.splice(Math.min(index, packages.length), 0, entry);
		changes.push({ path: ["packages"], from: undefined, to: packageSource(entry) });
	}
	if (packages.length === 0 && !state.packages.existed) delete settings.packages;
	else settings.packages = packages;
	return changes;
}

function backup(agentDir, stamp, name, target) {
	const dir = join(agentDir, ".mypi", "backups", stamp);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const copy = join(dir, `${name}.json`);
	copyFileSync(target, copy);
	chmodSync(copy, 0o600);
}

function pruneBackups(agentDir) {
	const root = join(agentDir, ".mypi", "backups");
	if (!existsSync(root)) return;
	// The oldest backup holds the files as they were before mypi; it is always kept.
	const stamps = readdirSync(root).sort();
	for (const stamp of stamps.slice(1, Math.max(1, stamps.length - (BACKUPS_KEPT - 1)))) {
		rmSync(join(root, stamp), { recursive: true, force: true });
	}
}

/**
 * Applies (or with `uninstall`, undoes) the managed configuration. Returns the changes per file.
 *
 * Every file is read and planned before anything is written, and the state (prior values, files
 * mypi created) is saved before the first file write, so a failure never loses what `--uninstall`
 * needs.
 */
export function applyConfig({ mypiPath, env = process.env, dryRun = false, uninstall = false, repoDir = REPO_DIR, now = new Date() }) {
	const agentDir = agentDirFor(env);
	const statePath = join(agentDir, ".mypi", "state.json");
	if (uninstall && !existsSync(statePath)) return [];
	const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { version: 1, leaves: {} };
	state.created ??= {};
	state.paths ??= {};
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const files = managedFiles(env, agentDir).map((file) => ({ ...file, path: state.paths[file.name] ?? file.path }));
	const settings = files.find((file) => file.locked);
	const release = dryRun ? undefined : lockSettings(settings.path);
	try {
		const plans = [];
		for (const file of files) {
			const { target, text } = readTarget(file.path);
			const document = parseJson(text, file.path);
			const prior = (state.leaves[file.name] ??= {});
			let changes;
			if (uninstall) {
				changes = restoreLeaves(document, prior);
				if (file === settings) changes.push(...restorePackages(document, state));
			} else {
				const template = substitute(JSON.parse(readFileSync(join(repoDir, "config", file.template), "utf8")), { MYPI: mypiPath });
				changes = applyLeaves(document, template, prior);
				if (file === settings) changes.push(...applyPackages(document, state, mypiPath, agentDir, bundledPackageNames(repoDir)));
				state.paths[file.name] = file.path;
			}
			const remove = uninstall && state.created[file.name] && Object.keys(document).length === 0;
			const next = formatJson(document, text);
			if (changes.length === 0 || (!remove && next === text)) continue;
			if (!uninstall && text === undefined) state.created[file.name] = true;
			plans.push({ file, target, text, next, remove, changes });
		}
		if (dryRun) return plans.map(({ file, changes }) => ({ file: file.path, changes }));

		if (!uninstall) {
			mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
			writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
		}
		for (const { file, target, text, next, remove } of plans) {
			if (text !== undefined) backup(agentDir, stamp, file.name, target);
			if (remove) rmSync(target, { force: true });
			else writeAtomic(target, next);
		}
		if (uninstall) rmSync(statePath, { force: true });
		pruneBackups(agentDir);
		return plans.map(({ file, changes }) => ({ file: file.path, changes }));
	} finally {
		release?.();
	}
}

function parseArgs(argv) {
	const options = { mypiPath: join(homedir(), ".pi", "mypi", "current"), dryRun: false, uninstall: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "--uninstall") options.uninstall = true;
		else if (arg === "--mypi") options.mypiPath = resolve(argv[++i] ?? "");
		else throw new Error(`unknown argument ${arg}`);
	}
	return options;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const options = parseArgs(process.argv.slice(2));
		const report = applyConfig(options);
		const verb = options.dryRun ? "would change" : "changed";
		if (report.length === 0) console.log("mypi config: nothing to change");
		for (const { file, changes } of report) {
			console.log(`${file}: ${verb}`);
			for (const change of changes) {
				console.log(`  ${change.path.join(".")}: ${JSON.stringify(change.from) ?? "(absent)"} -> ${JSON.stringify(change.to) ?? "(absent)"}`);
			}
		}
	} catch (error) {
		console.error(`mypi config: ${error.message}`);
		process.exitCode = 1;
	}
}
