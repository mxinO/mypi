#!/usr/bin/env node
// Upgrades one pinned plugin: npm run upgrade -- <package>@<exact version>
// Re-applies patches (a patch that no longer applies fails the run) and runs the offline tests.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const spec = process.argv[2];
const match = spec?.match(/^(@?[^@]+)@(\d+\.\d+\.\d+)$/);
if (!match) {
	console.error("usage: npm run upgrade -- <package>@<exact version>");
	process.exit(2);
}
const run = (cmd, args) => execFileSync(cmd, args, { cwd: repo, stdio: "inherit" });
run("npm", ["install", "--save-exact", `${match[1]}@${match[2]}`]);
run("npx", ["--no-install", "patch-package", "--error-on-fail", "--error-on-warn"]);
run("npm", ["test"]);
console.log(`\n${match[1]} is now ${match[2]}. Review the contract test changes, then commit and run ./install.sh.`);
