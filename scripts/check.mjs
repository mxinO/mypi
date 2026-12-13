#!/usr/bin/env node
// Type-checks the extensions against the Pi on PATH. Pi's packages are peers, never installed in
// node_modules, so their types are mapped to the global Pi in a temporary config.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piBin = realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
let pi = dirname(piBin);
while (!pi.endsWith(join("@earendil-works", "pi-coding-agent"))) {
	if (dirname(pi) === pi) throw new Error(`cannot find the Pi package from ${piBin}`);
	pi = dirname(pi);
}
const dir = mkdtempSync(join(tmpdir(), "mypi-check-"));
try {
	const config = join(dir, "tsconfig.json");
	writeFileSync(config, JSON.stringify({
		extends: join(repo, "tsconfig.json"),
		compilerOptions: {
			typeRoots: [join(repo, "node_modules", "@types")],
			paths: {
				"@earendil-works/pi-coding-agent": [join(pi, "dist", "index.d.ts")],
				"@earendil-works/pi-ai": [join(pi, "node_modules", "@earendil-works", "pi-ai", "dist", "index.d.ts")],
				typebox: [join(pi, "node_modules", "typebox", "build", "index.d.mts")],
			},
		},
		include: [join(repo, "extensions", "*.ts"), join(repo, "tests", "fixtures", "*.ts")],
	}));
	execFileSync(join(repo, "node_modules", ".bin", "tsc"), ["-p", config], { stdio: "inherit" });
} catch (error) {
	process.exitCode = error.status ?? 1; // tsc has printed its errors
} finally {
	rmSync(dir, { recursive: true, force: true });
}
