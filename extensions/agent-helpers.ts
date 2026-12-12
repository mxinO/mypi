// Pure helpers of extensions/agent.ts, kept free of Pi imports so tests can load them directly.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Runs at most `limit` tasks at once. A freed slot passes straight to the oldest waiter, and a task
 * whose signal is or becomes aborted before it gets a slot is dropped.
 */
export function slots(limit: number) {
	let running = 0;
	const waiting = new Set<() => void>();
	const acquire = (signal?: AbortSignal) =>
		new Promise<boolean>((done) => {
			if (signal?.aborted) return done(false);
			if (running < limit) {
				running++;
				return done(true);
			}
			const start = () => {
				signal?.removeEventListener("abort", drop);
				done(true);
			};
			const drop = () => {
				waiting.delete(start);
				done(false);
			};
			waiting.add(start);
			signal?.addEventListener("abort", drop, { once: true });
		});
	const release = () => {
		const next = waiting.values().next().value;
		if (next) {
			waiting.delete(next);
			next();
		} else running--;
	};
	return async <T>(signal: AbortSignal | undefined, run: () => Promise<T>, dropped: () => T): Promise<T> => {
		if (!(await acquire(signal))) return dropped();
		try {
			return await run();
		} finally {
			release();
		}
	};
}

// Pi's isLocalPath (utils/paths.js): these prefixes name package sources or URLs, not files.
const NON_LOCAL = ["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"];

/** Resolves a CLI resource path the way Pi's CLI does (resolvePath: `~`, `file://`, relative). */
export function cliPath(value: string, cwd = process.cwd(), home = homedir()): string {
	const trimmed = value.trim();
	if (NON_LOCAL.some((prefix) => trimmed.startsWith(prefix))) return value;
	let path = value;
	if (path === "~") path = home;
	else if (path.startsWith("~/")) path = join(home, path.slice(2));
	else if (path.startsWith("file://")) path = fileURLToPath(path);
	return resolve(cwd, path);
}
