// mypi's goals: the user states an objective once with `/goal`, and the agent keeps working across
// turns until it is achieved, blocked, paused or cleared. The loop runs at Pi's settle boundary and
// gives one more request at a time, with a hidden message restating the goal. It never runs while
// background commands or subagents are working, or the model's schedules for it are pending: their end
// message, or the schedule's run, starts the next turn instead.
// Registered by tasks.ts (which knows those tasks and whether this session is a subagent; subagents
// get no goal). Pure rules live in goal-core.ts. Design: DESIGN.md, "Goals are mypi's own".
//
// The model-facing text is in goal-core.ts.
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { SCHEDULED_PROMPT_KIND, unsaved } from "./schedule.ts";
import {
	countLap,
	describe,
	GOAL_KIND,
	type Goal,
	GOAL_MESSAGE_KIND as MESSAGE_KIND,
	GOAL_TOOL as TOOL,
	GOAL_CREATE_TOOL as CREATE_TOOL,
	CREATE_DESCRIPTION,
	OBJECTIVE_DESCRIPTION,
	type GoalStatus,
	goalTexts,
	type LapCounters,
	parseGoalCommand,
	restoreGoal,
	SUMMARY_DESCRIPTION,
	UPDATE_DESCRIPTION,
	withStatus,
} from "./goal-core.ts";

/** An RPC host that wants each lap as a run of its own (QiYan reports each as a turn) sets this. */
const LAP_RUNS = process.env.MYPI_GOAL_LAP_RUNS === "1";

/** How long `/goal` in print or JSON mode waits for its run to start before reporting a failure. */
const START_MS = 10_000;
/**
 * How soon after an aborted run a command's own event shows the abort was the command's, not Esc. Pi
 * gives no other sign: Esc and a command abort alike. Only /compact and the shutdown paths abort a run
 * (a switch, /new and /fork emit their own event before it, so their teardown's session_shutdown
 * counts; /tree refuses during a run). Between the run's agent_settled and session_before_compact Pi
 * only runs the other settle handlers, its deferred actions and prepareCompaction, in memory with no
 * network: milliseconds, even for a large session. A shutdown is timed from its first handler. Esc
 * and then typing "/compact" and Enter takes over a second.
 */
const COMMAND_ABORT_MS = 1000;

const CreateParams = Type.Object({
	objective: Type.String({ description: OBJECTIVE_DESCRIPTION }),
});

const UpdateParams = Type.Object({
	status: StringEnum(["complete", "blocked", "paused"] as const, { description: "complete, blocked or paused." }),
	summary: Type.String({ description: SUMMARY_DESCRIPTION }),
});

export interface GoalHost {
	/**
	 * What the loop waits for: running subagents and undelivered task messages (`others`), and running
	 * background commands by name (`commands`, "b1 (npm run dev)"), and the ids of the model's schedules
	 * made since `since` that can still fire (`scheduled`, "s1"; the user's own do not hold a goal).
	 */
	busy(since: number | undefined): { others: number; commands: string[]; scheduled: string[] };
	/** Whether this session is a subagent (decided at session_start). */
	child(): boolean;
}

export function registerGoal(pi: ExtensionAPI, host: GoalHost) {
	let enabled = false;
	let registered = false;
	let ctx: ExtensionContext | undefined;
	let goal: Goal | undefined;
	// This session's id, stamped on each goal it saves.
	let owner: string | undefined;
	const counters: LapCounters = { failed: 0, idle: 0 };
	let lap = { tools: 0, updated: false, scheduled: false };
	// The goal id the model has seen in a request, and the one announced in this process.
	let seenGoalId: string | undefined;
	let announcedGoalId: string | undefined;
	// Whether a run is going (from agent_start to agent_settled), and whether one started since `/goal`.
	let running = false;
	/** Under LAP_RUNS: the lap the boundary decided on, started once the run settles. */
	let nextLap: { goalId: string; laps: number; text: string } | undefined;
	let started = false;
	// The pause an aborted run in the TUI made, until a command's own event undoes it or the next run starts.
	let escPause: { goal: Goal; at: number } | undefined;
	// When this session's shutdown began (tasks.ts's first shutdown handler says).
	let shutdownAt: number | undefined;
	// Background commands and the model's schedules already named to the model for this goal: a server or
	// watcher never ends, so the loop names them once, then waits for them (the status line says so).
	const named = new Set<string>();
	let waiting: string[] = [];

	const status = () => {
		if (!ctx) return;
		let text: string | undefined;
		if (goal?.status === "active") text = waiting.length ? `goal waiting for ${waiting.join(", ")}` : `goal active, lap ${goal.laps}`;
		else if (goal?.status === "paused" || goal?.status === "blocked") text = `goal ${goal.status}: /goal resume continues it`;
		ctx.ui.setStatus("goal", text);
	};
	// Print and JSON mode have no UI: errors go to stderr, and print mode's info to stdout (JSON mode's
	// stdout is its event stream).
	const report = (reportCtx: ExtensionContext, text: string, level: "info" | "error") => {
		if (reportCtx.mode === "print" || reportCtx.mode === "json") {
			if (level === "error") {
				process.stderr.write(`mypi: ${text}\n`);
				process.exitCode = 1;
			} else if (reportCtx.mode === "print") process.stdout.write(`${text}\n`);
			return;
		}
		reportCtx.ui.notify(text, level);
	};
	const save = (next: Goal | undefined) => {
		goal = next && { ...next, owner };
		pi.appendEntry(GOAL_KIND, goal ?? { cleared: true, updatedAt: Date.now() });
		status();
	};
	// The tool stays on, goal or not: switching it on and off would change the tool list at the head of
	// the request, a prompt-cache miss for the whole conversation on most models. Without an active goal
	// it refuses (goalTexts.noGoal). Registering turns it on; this also turns it on after /tree, whose
	// tool restore turns off a tool that an older version's goal switched off. Both run before any request.
	const tool = () => {
		const active = pi.getActiveTools();
		const missing = [CREATE_TOOL, TOOL].filter((name) => !active.includes(name));
		if (missing.length) pi.setActiveTools([...active, ...missing]);
	};
	const resetCounters = () => {
		counters.failed = 0;
		counters.idle = 0;
		lap = { tools: 0, updated: false, scheduled: false };
		named.clear();
		waiting = [];
	};
	const message = (current: Goal, text: string, display: boolean) => ({
		customType: MESSAGE_KIND,
		content: text,
		display,
		details: { goalId: current.goalId },
	});

	// Tells the model about a goal that was set or resumed. Idle: starts a turn (not in RPC, where the
	// client starts it); while a run is going: a hidden steer, read at the model's next step.
	async function announce(current: Goal, commandCtx: ExtensionCommandContext) {
		if (running) {
			announcedGoalId = current.goalId;
			pi.sendMessage(message(current, goalTexts.first(current.objective), false), { deliverAs: "steer" });
			return;
		}
		// RPC: the client starts the turn, and before_agent_start tells the model then.
		if (commandCtx.mode === "rpc") return;
		// Not running but not idle: a run about to start (before_agent_start then tells the model) or a
		// manual compaction.
		if (!commandCtx.isIdle()) return report(commandCtx, "The goal is set; it starts with the next run, or with /goal resume once the agent is idle.", "info");
		if (!commandCtx.model) return report(commandCtx, "The goal is set, but no model is selected; select one, then /goal resume.", "error");
		announcedGoalId = current.goalId;
		started = false;
		pi.sendMessage(message(current, goalTexts.first(current.objective), true), { triggerTurn: true });
		// Print and JSON mode end when the command returns, so they wait for the whole goal run. The TUI
		// never waits: its input loop awaits this command.
		if (commandCtx.mode !== "print" && commandCtx.mode !== "json") return;
		const deadline = Date.now() + START_MS;
		while (!started && commandCtx.isIdle()) {
			if (Date.now() > deadline) return report(commandCtx, "The goal's run did not start.", "error");
			await new Promise((done) => setTimeout(done, 50));
		}
		await commandCtx.waitForIdle();
	}

	// The model was told to work toward the goal until it is achieved; when the user stops a goal it has
	// seen or been sent, a hidden note says so: at its next step during a run, or with the next prompt.
	// (One sent but not yet seen, a steer set mid-run, still reaches it.) A later resume then restates
	// the goal, as RPC's resume starts no turn of its own.
	function tellStopped(current: Goal, text: string) {
		if (seenGoalId !== current.goalId && announcedGoalId !== current.goalId) return;
		pi.sendMessage(message(current, text, false), running ? { deliverAs: "steer" } : { triggerTurn: false });
		announcedGoalId = undefined;
	}

	function register() {
		if (registered) return;
		registered = true;
		pi.registerCommand("goal", {
			description: "Set a goal the agent works toward across turns: /goal <objective>, /goal pause|resume|clear, /goal alone shows it",
			handler: async (args, commandCtx) => {
				const command = parseGoalCommand(args);
				if (typeof command === "string") return report(commandCtx, command, "error");
				const now = Date.now();
				switch (command.verb) {
					case "show":
						return report(commandCtx, describe(goal), "info");
					case "set": {
						const next: Goal = { goalId: randomUUID(), objective: command.objective, status: "active", laps: 0, updatedAt: now, since: now };
						resetCounters();
						save(next);
						await announce(next, commandCtx);
						// The TUI started no run (a compaction, no model): Pi writes a new session's file only with its
						// first message. (In RPC the client starts the run.)
						if (commandCtx.mode === "tui" && announcedGoalId !== next.goalId && unsaved(commandCtx)) {
							commandCtx.ui.notify("Pi saves this session with its first message: quitting before then loses this goal.", "warning");
						}
						return;
					}
					case "pause":
						if (goal?.status !== "active") return report(commandCtx, describe(goal), "info");
						tellStopped(goal, goalTexts.paused);
						return save(withStatus(goal, "paused", command.reason ?? "paused by the user", now));
					case "resume": {
						if (!goal || goal.status === "complete" || (goal.status === "active" && running)) return report(commandCtx, describe(goal), "info");
						// An active goal with no run (after a restart, a compaction or a missing model) starts again.
						const next = withStatus(goal, "active", undefined, now);
						resetCounters();
						save(next);
						return announce(next, commandCtx);
					}
					case "clear":
						if (!goal) return report(commandCtx, describe(goal), "info");
						if (goal.status === "active") tellStopped(goal, goalTexts.cleared);
						save(undefined);
						return;
				}
			},
		});

		// The model sets a goal only when the user asks (as Codex's create_goal). It is called during a
		// run, so the goal arrives as the hidden steer /goal sends mid-run; the user is told it was set.
		pi.registerTool({
			name: CREATE_TOOL,
			label: "Goal create",
			description: CREATE_DESCRIPTION,
			parameters: CreateParams,
			async execute(_toolCallId, params) {
				const objective = params.objective.trim();
				if (!objective) throw new Error(goalTexts.emptyObjective);
				if (goal?.status === "active") throw new Error(goalTexts.exists(goal.objective));
				const now = Date.now();
				const next: Goal = { goalId: randomUUID(), objective, status: "active", laps: 0, updatedAt: now, since: now };
				resetCounters();
				save(next);
				announcedGoalId = next.goalId;
				pi.sendMessage(message(next, goalTexts.first(next.objective), false), { deliverAs: "steer" });
				if (ctx && ctx.mode !== "print" && ctx.mode !== "json") {
					ctx.ui.notify(`The model set a goal at your request; /goal pause or /goal clear stops it.\n${objective}`, "info");
				}
				return { content: [{ type: "text" as const, text: goalTexts.created }], details: {} };
			},
		});

		pi.registerTool({
			name: TOOL,
			label: "Goal update",
			description: UPDATE_DESCRIPTION,
			parameters: UpdateParams,
			async execute(_toolCallId, params) {
				const text = (line: string) => ({ content: [{ type: "text" as const, text: line }], details: {} });
				if (goal?.status !== "active") throw new Error(goalTexts.noGoal);
				// A call meant for a goal the model never saw must not end the new one.
				if (seenGoalId !== goal.goalId) throw new Error(goalTexts.changed);
				lap.updated = true;
				const next = params.status as GoalStatus;
				save(withStatus(goal, next, params.summary.trim() || undefined, Date.now()));
				return text(goalTexts.marked(next));
			},
		});
	}

	const restore = (startCtx: ExtensionContext, fork: boolean) => {
		ctx = startCtx;
		owner = startCtx.sessionManager.getSessionId();
		goal = restoreGoal(startCtx.sessionManager.getBranch() as any[]);
		// A fork copies the parent's records; its goal waits for the user, like tasks.ts not adopting them.
		// `pi --fork` starts with reason "startup", so a goal another session saved counts too.
		const copied = fork || (goal?.owner !== undefined && goal.owner !== owner);
		if (copied && goal?.status === "active") save(withStatus(goal, "paused", "copied by a fork; /goal resume continues it", Date.now()));
		resetCounters();
		status();
	};

	pi.on("session_start", (event, startCtx) => {
		shutdownAt = undefined;
		escPause = undefined;
		enabled = !host.child();
		if (!enabled) return;
		register();
		tool();
		restore(startCtx, event.reason === "fork");
	});
	pi.on("session_tree", (_event, treeCtx) => {
		if (!enabled) return;
		tool();
		restore(treeCtx, false);
	});

	// A goal the model has not been told about in this process (RPC, where the client starts the turn, or
	// after a restart) is restated, hidden, as the run starts.
	pi.on("before_agent_start", () => {
		if (!enabled || goal?.status !== "active" || announcedGoalId === goal.goalId) return;
		announcedGoalId = goal.goalId;
		return { message: message(goal, goalTexts.first(goal.objective), false) };
	});

	// What the model has seen: a request whose messages carry the current goal's id.
	pi.on("context", (event) => {
		if (!enabled || !goal || seenGoalId === goal.goalId) return;
		const id = goal.goalId;
		if (event.messages.some((each: any) => each.role === "custom" && each.customType === MESSAGE_KIND && each.details?.goalId === id)) seenGoalId = id;
	});

	pi.on("tool_execution_start", () => {
		lap.tools++;
	});
	pi.on("message_end", (event) => {
		const message = event.message as any;
		if (message.role === "custom" && message.customType === SCHEDULED_PROMPT_KIND) lap.scheduled = true;
	});
	pi.on("agent_start", () => {
		running = true;
		started = true;
		// A run after the Esc: the pause stands.
		escPause = undefined;
		if (waiting.length) {
			waiting = [];
			status();
		}
	});

	// The loop. Registered after tasks.ts's own boundary handler, so it runs second and sees its result.
	pi.on("agent_before_settle", (event) => {
		const done = lap;
		lap = { tools: 0, updated: false, scheduled: false };
		// A run that did something is progress, whether or not the loop counts it below. A run skipped
		// while a subagent worked used to leave the idle count where it was, so three "still waiting"
		// replies an hour apart, each between runs of real work, blocked a goal that was progressing.
		if (done.tools > 0 || done.updated) counters.idle = 0;
		if (!enabled || goal?.status !== "active" || event.continue) return;
		// Subagents running or task messages on the way: those start the next turn.
		const busy = host.busy(goal.since);
		const before = waiting.join();
		waiting = [...busy.commands, ...busy.scheduled];
		if (busy.others > 0) return void (waiting.join() !== before && status());
		// Running commands and the model's schedules are waited for too, but named to the model once
		// first: one that never ends (a server) must not stall the goal unseen.
		const unnamed = busy.commands.filter((command) => !named.has(command));
		const unnamedScheduled = busy.scheduled.filter((id) => !named.has(id));
		const held = !unnamed.length && !unnamedScheduled.length && waiting.length > 0;
		// While a background command runs the agent is working, so no run counts toward the idle limit:
		// "waiting for the job" is the right answer then, not a stall. Its end message starts the next
		// turn. A run a schedule started still counts when nothing else runs, so a recurring check-back
		// the goal no longer needs cannot hold it for the schedule's whole life.
		const counted = busy.commands.length === 0 && (!held || done.scheduled);
		const reason = counted ? countLap(counters, { failed: event.outcome === "error", tools: done.tools, updated: done.updated }) : undefined;
		if (held && !reason) return void (waiting.join() !== before && status());
		waiting = [];
		if (reason) {
			const ended = withStatus(goal, "blocked", reason, Date.now());
			goal = ended;
			status();
			return {
				entries: [
					...event.entries,
					{ type: "custom", customType: GOAL_KIND, data: ended },
					{ type: "custom_message", customType: MESSAGE_KIND, content: goalTexts.ended(reason), display: true, details: { goalId: ended.goalId } },
				],
			};
		}
		for (const name of [...unnamed, ...unnamedScheduled]) named.add(name);
		const next: Goal = { ...goal, laps: goal.laps + 1, updatedAt: Date.now() };
		goal = next;
		status();
		const text = [goalTexts.continuation(next), unnamed.length && goalTexts.stillRunning(unnamed), unnamedScheduled.length && goalTexts.scheduled(unnamedScheduled)].filter(Boolean).join("\n\n");
		if (LAP_RUNS) {
			// The run ends here; agent_settled starts the lap as a run of its own, unless the run was aborted.
			nextLap = { goalId: next.goalId, laps: next.laps, text };
			return { entries: [...event.entries, { type: "custom", customType: GOAL_KIND, data: next }] };
		}
		return {
			entries: [
				...event.entries,
				{ type: "custom", customType: GOAL_KIND, data: next },
				{ type: "custom_message", customType: MESSAGE_KIND, content: text, display: false, details: { goalId: next.goalId, lap: next.laps } },
			],
			continue: true,
		};
	});

	// Esc in the TUI pauses the goal: the user stopped the run. Elsewhere an abort leaves it active (an RPC
	// host pauses explicitly; Pi aborts on its own shutdown, which must not pause a goal the host will resume).
	// The TUI also aborts a run for /compact, a session switch, /fork, /tree and quitting, each followed at
	// once by its own event: that undoes the pause.
	pi.on("agent_settled", (event, settledCtx) => {
		running = false;
		const lapRun = nextLap;
		nextLap = undefined;
		if (!enabled) return;
		// The boundary changed the goal before Pi committed its entries; the file is what counts.
		goal = restoreGoal(settledCtx.sessionManager.getBranch() as any[]);
		status();
		if (lapRun && !event.aborted) {
			// After everything else this settle queued (a schedule that came due, say) has had its turn: a
			// run started by then carries the goal on at its own end, so the lap is dropped.
			setTimeout(() => {
				if (!enabled || running || !ctx?.isIdle()) return;
				if (goal?.status !== "active" || goal.goalId !== lapRun.goalId || goal.laps !== lapRun.laps) return;
				pi.sendMessage(
					{ customType: MESSAGE_KIND, content: lapRun.text, display: false, details: { goalId: lapRun.goalId, lap: lapRun.laps } },
					{ triggerTurn: true },
				);
			}, 0);
			return;
		}
		if (!event.aborted || settledCtx.mode !== "tui" || goal?.status !== "active") return;
		const active = goal;
		save(withStatus(goal, "paused", "paused by Esc", Date.now()));
		escPause = { goal: active, at: Date.now() };
	});
	for (const event of ["session_before_compact", "session_before_switch", "session_before_fork", "session_before_tree", "session_shutdown"] as const) {
		pi.on(event as any, () => {
			const pause = escPause;
			escPause = undefined;
			// A shutdown is timed from its start (slower handlers, stopping subagents, run before this one).
			const at = event === "session_shutdown" ? (shutdownAt ?? Date.now()) : Date.now();
			if (!enabled || !pause || at - pause.at > COMMAND_ABORT_MS) return;
			if (goal?.goalId !== pause.goal.goalId || goal.status !== "paused" || goal.reason !== "paused by Esc") return;
			save(withStatus(goal, "active", undefined, Date.now()));
		});
	}

	return {
		/** The session's shutdown has begun. */
		shuttingDown: () => {
			shutdownAt = Date.now();
		},
		/** The active goal's objective, for the note after a compaction (compaction.ts). */
		objective: () => (enabled && goal?.status === "active" ? goal.objective : undefined),
		/**
		 * Called when a schedule changes. A goal waiting with nothing left to wait for (the user deleted
		 * the schedule it waited for, say) gets its next lap now: nothing else would start one.
		 */
		recheck() {
			if (!enabled || goal?.status !== "active" || running || !waiting.length || !ctx?.isIdle()) return;
			const busy = host.busy(goal.since);
			const left = [...busy.commands, ...busy.scheduled];
			if (busy.others > 0 || left.length) {
				if (left.join() !== waiting.join()) {
					waiting = left;
					status();
				}
				return;
			}
			waiting = [];
			const next: Goal = { ...goal, laps: goal.laps + 1, updatedAt: Date.now() };
			save(next);
			pi.sendMessage({ ...message(next, goalTexts.continuation(next), false), details: { goalId: next.goalId, lap: next.laps } }, { triggerTurn: true });
		},
	};
}
