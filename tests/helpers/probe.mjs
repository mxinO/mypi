// Starts Pi with only mypi loaded, in a temporary agent dir set up by apply-config, and reports
// the registered tools and commands.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyConfig } from "../../scripts/apply-config.mjs";
import { startPi } from "./pi-rpc.mjs";

export const REPO_DIR = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROBE = join(REPO_DIR, "tests", "fixtures", "list-tools.ts");

/** A temporary agent dir with mypi's managed config; `live` links the user's auth and models. */
export function makeAgentDir({ live = false } = {}) {
	const root = mkdtempSync(join(tmpdir(), "mypi-test-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const env = { PI_CODING_AGENT_DIR: agentDir, XDG_CONFIG_HOME: join(root, "xdg") };
	applyConfig({ mypiPath: REPO_DIR, env });
	if (live) {
		const userAgentDir = join(homedir(), ".pi", "agent");
		for (const name of ["auth.json", "models.json"]) symlinkSync(join(userAgentDir, name), join(agentDir, name));
		// The user's default model, so a live run talks to the model they use.
		const user = JSON.parse(readFileSync(join(userAgentDir, "settings.json"), "utf8"));
		const path = join(agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(path, "utf8"));
		for (const key of ["defaultProvider", "defaultModel"]) if (user[key]) settings[key] = user[key];
		writeFileSync(path, JSON.stringify(settings, null, 2));
	}
	return { root, agentDir, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** The environment a test Pi runs with: the caller's, minus mypi's own switches, plus overrides. */
export function testEnv(extra) {
	const env = { ...process.env, PI_OFFLINE: "1" };
	for (const name of Object.keys(env)) if (name.startsWith("PI_BG_")) delete env[name];
	return { ...env, ...extra };
}

export function startMypi({ agent, cwd, extraArgs = [], env = {} }) {
	mkdirSync(join(agent.root, "sessions"), { recursive: true });
	return startPi({
		cwd: cwd ?? agent.root,
		env: testEnv({ ...agent.env, ...env }),
		args: ["--no-extensions", "--no-mcp", "-e", REPO_DIR, ...extraArgs, "--session-dir", join(agent.root, "sessions")],
	});
}

export async function probe(agent) {
	const out = join(agent.root, "probe.json");
	const pi = startMypi({ agent, extraArgs: ["-e", PROBE], env: { MYPI_PROBE_OUT: out } });
	try {
		await pi.request({ type: "get_state" }, 60_000);
		const deadline = Date.now() + 30_000;
		while (!existsSync(out)) {
			if (Date.now() > deadline) throw new Error(`probe wrote nothing; stderr: ${pi.stderr().slice(-2000)}`);
			await new Promise((r) => setTimeout(r, 100));
		}
		return JSON.parse(readFileSync(out, "utf8"));
	} finally {
		await pi.close();
	}
}
