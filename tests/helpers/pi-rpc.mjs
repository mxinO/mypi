// Minimal driver for `pi --mode rpc` used by mypi's tests.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** `answer(event)` may return a value for an input dialog; otherwise every dialog is declined. */
export function startPi({ args = [], env = {}, cwd, answer }) {
	const child = spawn("pi", ["--mode", "rpc", ...args], {
		cwd,
		env: { ...process.env, ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const events = [];
	const waiters = new Set();
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	createInterface({ input: child.stdout }).on("line", (line) => {
		let event;
		try { event = JSON.parse(line); } catch { return; }
		// RPC mode has no UI: decline dialogs so a plugin never blocks on one.
		if (event.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(event.method)) {
			const value = answer?.(event);
			const response = value === undefined ? { cancelled: true } : event.method === "confirm" ? { confirmed: Boolean(value) } : { value };
			child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: event.id, ...response }) + "\n");
		}
		events.push(event);
		for (const waiter of waiters) waiter();
	});
	const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));

	function waitFor(predicate, timeoutMs) {
		return new Promise((resolve, reject) => {
			const check = () => {
				const found = events.find(predicate);
				if (found) { waiters.delete(check); clearTimeout(timer); resolve(found); }
			};
			const timer = setTimeout(() => {
				waiters.delete(check);
				reject(new Error(`timed out after ${timeoutMs} ms; stderr: ${stderr.slice(-2000)}`));
			}, timeoutMs);
			waiters.add(check);
			check();
			exited.then(() => {
				if (waiters.has(check)) { waiters.delete(check); clearTimeout(timer); reject(new Error(`pi exited; stderr: ${stderr.slice(-2000)}`)); }
			});
		});
	}

	let nextId = 0;
	async function request(command, timeoutMs = 30_000) {
		const id = `req-${++nextId}`;
		child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
		const response = await waitFor((event) => event.type === "response" && event.id === id, timeoutMs);
		if (!response.success) throw new Error(`${command.type} failed: ${response.error}`);
		return response.data;
	}

	/** Sends a prompt and resolves with the events of that run once the agent settles. */
	async function prompt(message, timeoutMs) {
		const start = events.length;
		await request({ type: "prompt", message });
		await waitFor((event, index) => index >= start && event.type === "agent_end", timeoutMs);
		return events.slice(start);
	}

	async function close() {
		child.stdin.end();
		const timer = setTimeout(() => child.kill("SIGTERM"), 5_000);
		await exited;
		clearTimeout(timer);
	}

	return { child, events, request, prompt, close, stderr: () => stderr };
}

/** Tool calls in a run's events, as { name, args, result, isError }. */
export function toolCalls(events) {
	const calls = new Map();
	for (const event of events) {
		if (event.type === "tool_execution_start") calls.set(event.toolCallId, { name: event.toolName, args: event.args });
		if (event.type === "tool_execution_end") {
			const call = calls.get(event.toolCallId) ?? { name: event.toolName };
			calls.set(event.toolCallId, { ...call, result: event.result, isError: event.isError });
		}
	}
	return [...calls.values()];
}
