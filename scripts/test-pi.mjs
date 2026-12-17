#!/usr/bin/env node
// Tests mypi against another Pi version before you upgrade to it:
//   npm run test:pi                  the latest Pi on npm
//   npm run test:pi -- 1.11.0        a given version
//   npm run test:pi -- 1.11.0 --live also the live tests (uses your models)
// Pi is installed into a prefix in your cache folder; the Pi on PATH is not touched. Prints the breaking
// changes Pi lists since the version mypi is tested with, then runs the type check and the tests.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PI = "@earendil-works/pi-coding-agent";
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const live = args.includes("--live");
const tested = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).engines.pi;
const version = args.find((arg) => !arg.startsWith("--")) ??
	execFileSync("npm", ["view", PI, "version"], { encoding: "utf8" }).trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a Pi version: ${version}`);

// In the user's own cache, not a shared /tmp path another user could create first and fill with
// a `pi` of their own, which would then run first on PATH.
const prefix = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "mypi", `pi-${version}`);
const pkg = join(prefix, "lib", "node_modules", ...PI.split("/"));
if (!existsSync(join(pkg, "package.json"))) {
	console.log(`Installing Pi ${version} into ${prefix}`);
	rmSync(prefix, { recursive: true, force: true });
	execFileSync("npm", ["install", "-g", "--prefix", prefix, `${PI}@${version}`, "--no-audit", "--no-fund", "--loglevel=error", "--no-update-notifier"], { stdio: "inherit" });
}

// Breaking changes of every release after the tested one, up to this one.
const newer = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
const changelog = readFileSync(join(pkg, "CHANGELOG.md"), "utf8");
for (const section of changelog.split(/^(?=## \[)/m)) {
	const v = section.match(/^## \[(\d+\.\d+\.\d+)\]/)?.[1];
	if (!v || newer(v, tested) <= 0 || newer(v, version) > 0) continue;
	const breaking = section.match(/^### Breaking Changes\n([\s\S]*?)(?=^### |(?![\s\S]))/m)?.[1].trim();
	console.log(`\nPi ${v} breaking changes: ${breaking ? `\n${breaking}` : "none listed"}`);
}

const env = { ...process.env, PATH: `${join(prefix, "bin")}:${process.env.PATH}` };
const steps = [["type check", "check"], ["offline tests", "test"], ...(live ? [["live tests", "test:live"]] : [])];
const results = steps.map(([name, script]) => {
	console.log(`\n== ${name} on Pi ${version}`);
	return [name, spawnSync("npm", ["run", "--silent", script], { cwd: repo, env, stdio: "inherit" }).status === 0];
});
console.log(`\nPi ${version} (mypi is tested with ${tested}):`);
for (const [name, ok] of results) console.log(`  ${ok ? "pass" : "FAIL"}  ${name}`);
if (!live) console.log("  (behaviour changes need the live tests: add --live)");
process.exitCode = results.every(([, ok]) => ok) ? 0 : 1;
