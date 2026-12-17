// An in-process stand-in for Pi's extension API, for the timing and ordering cases a real Pi cannot be
// steered into on cue (a manual compaction, a shutdown under way, a session file not yet written).
// Saved entries land in `entries`, which the session manager also reads; sent messages in `sent`.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Pi's packages are peers, never installed here: resolve them from the Pi on PATH, as Pi itself does
// for its extensions (and scripts/check.mjs for their types).
let piDir = dirname(realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim()));
while (!piDir.endsWith(join("@earendil-works", "pi-coding-agent"))) piDir = dirname(piDir);
const fromPi = pathToFileURL(join(piDir, "package.json")).href;
registerHooks({
	resolve(specifier, context, next) {
		if (specifier !== "typebox" && !specifier.startsWith("@earendil-works/")) return next(specifier, context);
		try {
			return next(specifier, context);
		} catch {
			return next(specifier, { ...context, parentURL: fromPi });
		}
	},
});

/**
 * A fake `pi` and the `ctx` its handlers get. `state.idle` is what ctx.isIdle() answers. Each has its own
 * session id, so background commands get an output folder of their own; `cleanup()` removes it.
 */
export function fakePi({ mode = "tui", sessionId = `stub-${randomUUID()}`, entries = [], sessionFile = "/sessions/s.jsonl", flags = {} } = {}) {
	const handlers = new Map();
	const commands = new Map();
	const tools = new Map();
	const sent = [];
	const notices = [];
	const state = { idle: true };
	let active = [];
	const sessionManager = {
		getSessionId: () => sessionId,
		getSessionFile: () => sessionFile,
		getEntries: () => entries,
		getBranch: () => entries,
		getLeafEntry: () => entries.at(-1),
	};
	const ctx = {
		mode,
		model: {},
		cwd: process.cwd(),
		isIdle: () => state.idle,
		hasPendingMessages: () => false,
		waitForIdle: async () => {},
		sessionManager,
		ui: { notify: (text, level) => notices.push({ text, level }), setStatus() {}, input: async () => undefined },
	};
	const pi = {
		on(name, handler) {
			if (!handlers.has(name)) handlers.set(name, []);
			handlers.get(name).push(handler);
		},
		registerCommand: (name, command) => commands.set(name, command),
		registerTool: (tool) => tools.set(tool.name, tool),
		registerFlag: (name, options) => (name in flags ? undefined : (flags[name] = options.default)),
		getFlag: (name) => flags[name],
		getSettings: () => ({}),
		appendUsage() {},
		sendMessage: (message, options) => sent.push({ message, options }),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data: structuredClone(data) }),
		getActiveTools: () => active,
		setActiveTools: (tools) => (active = tools),
	};
	/** Runs every handler of an event in order, as Pi does; returns the last result. */
	const emit = async (name, event = {}) => {
		let result;
		for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
		return result;
	};
	const command = (name, args = "") => commands.get(name).handler(args, ctx);
	const cleanup = () => rmSync(join(tmpdir(), `mypi-${userInfo().uid}`, sessionId), { recursive: true, force: true });
	return { pi, ctx, state, entries, sent, notices, tools, emit, command, sessionId, cleanup };
}
