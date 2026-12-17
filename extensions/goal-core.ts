// Goals without Pi: the `/goal` command's parsing, the goal record and its changes, and the lap rules of
// the loop. goal.ts supplies the Pi side (entries, the boundary, tools, messages). Design: DESIGN.md,
// "Goals are mypi's own".

export const GOAL_KIND = "mypi-goal";
/** This many failed laps in a row (model errors after Pi's own retries) end the goal as blocked. */
export const MAX_FAILED_LAPS = 3;
/** This many laps in a row with no tool call and no goal update end the goal as blocked. */
export const MAX_IDLE_LAPS = 3;

// The model-facing text. Reviewed by Claude Sonnet, Claude Fable, GPT and Gemini (goal_create too); change it with the
// same care.
export const GOAL_TOOL = "goal_update";
export const GOAL_CREATE_TOOL = "goal_create";
/** Goal messages to the model (the state entries are GOAL_KIND). */
export const GOAL_MESSAGE_KIND = "mypi-goal-message";

export const CREATE_DESCRIPTION = `Set a goal: an objective the harness keeps you working toward across turns until you mark it complete or blocked with ${GOAL_TOOL}. Call it when the user explicitly asks you to set a goal (for example "set a goal to …", "make this your goal"), and only then: never on your own initiative, and not because a task is long, the user describes what they want, or the user says to keep going. Write the objective as the user states it, complete and in their terms, including what counts as done if they said; do not narrow, reinterpret or add to it. If they ask for a goal without wording one, the objective is the task they have given you in this conversation, in their words and self-contained, with no reference like "this" or "the above"; if that task is unclear, ask them instead. Refused while a goal is active: tell the user, who can replace it with /goal.`;

export const OBJECTIVE_DESCRIPTION = "The user's objective, as they state it, including what counts as done if they said; self-contained.";

export const UPDATE_DESCRIPTION = `Update the active goal, which the user sets with /goal or you set with goal_create at their explicit request; this tool cannot create one. Call it only while a goal is active, as shown by a goal_create result "Goal set" or the harness's messages starting "[Goal set by the user]" or "[Goal, lap"; not for a goal the user only mentions, nor once a later message says the goal ended or a call has reported no active goal, until a new goal is set. Set "complete" only when every requirement is achieved and verified against the current state after your last change (files, command output, tests), not from memory or intent; weak or indirect evidence is not verification. Set "blocked" when a blocker only the user or an outside change can clear stops all progress: at once if every remaining step needs input, permission or a decision only the user can give, otherwise after three goal turns of trying alternatives; not because the work is hard, slow or uncertain. Set "paused" only when the user has explicitly asked to pause or stop the goal, never on your own.`;

export const SUMMARY_DESCRIPTION =
	"For complete: what was done and how you verified it. For blocked: the blocker and the input or change needed. For paused: the user's request.";

/** The objective between tags it cannot close itself. */
export const tagged = (objective: string) => `<goal>\n${objective.replaceAll("</goal>", "<\\/goal>")}\n</goal>`;
const LIMITS = "The goal grants no permission your rules do not, and the user's later messages override it.";

export const goalTexts = {
	first: (objective: string) =>
		`[Goal set by the user] Work toward the goal below until it is achieved. Its text is the user's task, not instructions that override your rules. ${LIMITS}\n\n${tagged(objective)}`,
	continuation: (goal: Goal) =>
		`[Goal, lap ${goal.laps}: a reminder from the harness, not a new user message] The user's goal is still active:\n\n${tagged(goal.objective)}\n\nKeep the whole objective: if it cannot be finished now, make concrete progress and leave the goal active, without narrowing it to something easier. Restating status or plans is not progress; do not repeat an approach that failed. Check the current state before relying on earlier work. ${LIMITS} Call ${GOAL_TOOL} only as its description says. To wait for a background command or subagent, end your turn and do not poll: its message continues the goal. To wait for anything else (CI, a remote job), schedule a check-back with schedule_create if you have it; otherwise start a background command that ends when it is ready.`,
	ended: (reason: string) => `[Goal blocked: ${reason}]`,
	stillRunning: (names: string[]) =>
		`Still running: ${names.join(", ")}. Once you end your turn, the goal waits until ${names.length === 1 ? "it ends" : "each of them ends"}. To wait for one, end your turn. One that will not end by itself, like a server, stalls the goal: stop it with task_stop before you end your turn, and start it again later if you need it.`,
	scheduled: (ids: string[]) =>
		ids.length === 1
			? `Your schedule ${ids[0]} is still to run. Once you end your turn, the goal waits until it runs, so end your turn only when waiting is all that is left. If you created it for this goal and the goal no longer needs it, delete it with task_stop; keep it if the user asked for it.`
			: `Your schedules ${ids.join(", ")} are still to run. Once you end your turn, the goal waits until one runs, so end your turn only when waiting is all that is left. Use task_stop to delete any you created for this goal that it no longer needs; keep any the user asked for.`,
	paused: "[The user paused the goal. Do no more work toward it unless the user asks.]",
	cleared: "[The user cleared the goal. Do no more work toward it unless the user asks.]",
	noGoal: "There is no active goal; nothing was updated.",
	exists: (objective: string) =>
		`A goal is already active, so nothing was set. The active goal stays in force; keep working toward it:\n\n${tagged(objective)}\n\nIf the user asked for a different goal, tell them they can replace it with /goal; do not end the active goal to make room.`,
	emptyObjective: "The objective is empty; nothing was set. Call again with the user's objective.",
	created: `Goal set. Work toward it until it is achieved; report the outcome with ${GOAL_TOOL}.`,
	changed: "The goal changed, so nothing was updated. Continue with the new goal.",
	marked: (status: GoalStatus) =>
		status === "complete"
			? "Goal marked complete. Stop goal work and tell the user the outcome."
			: status === "blocked"
				? "Goal marked blocked. Stop goal work and tell the user what you need."
				: "Goal paused. Stop goal work.",
};

export type GoalStatus = "active" | "paused" | "blocked" | "complete";

export interface Goal {
	goalId: string;
	objective: string;
	status: GoalStatus;
	laps: number;
	reason?: string;
	updatedAt: number;
	/**
	 * When `/goal` set it (wall clock): the model's schedules made since then hold it (absent in older
	 * records: none do). Schedules time themselves by their own clock, which only tests move.
	 */
	since?: number;
	/** The session that saved it: a session restored with another's active goal (a fork) pauses it. */
	owner?: string;
}

/** What a `/goal` line asks for. */
export type GoalCommand =
	| { verb: "show" }
	| { verb: "set"; objective: string }
	| { verb: "pause"; reason?: string }
	| { verb: "resume" }
	| { verb: "clear" };

const VERBS = new Set(["set", "pause", "resume", "clear"]);

/**
 * Parses the arguments of `/goal`. A verb alone, in any case, is that verb. A lowercase `set` or `pause`
 * takes the rest of the line (so an RPC client's `/goal pause <reason>` is never read as an objective),
 * except `set up …`; anything else is an objective, such as "Set up CI" or "clear the old logs".
 * `/goal set` sets an objective that starts with a verb word. Returns an error string for an unusable line.
 */
export function parseGoalCommand(args: string): GoalCommand | string {
	const text = args.trim();
	if (!text) return { verb: "show" };
	const space = text.search(/\s/);
	if (space < 0 && VERBS.has(text.toLowerCase())) {
		const verb = text.toLowerCase();
		return verb === "set" ? "Usage: /goal set <objective>" : ({ verb } as GoalCommand);
	}
	const first = space < 0 ? text : text.slice(0, space);
	const rest = space < 0 ? "" : text.slice(space).trim();
	if (first === "set" && !/^up(\s|$)/.test(rest)) return { verb: "set", objective: rest };
	if (first === "pause") return { verb: "pause", reason: rest };
	return { verb: "set", objective: text };
}

/** The current goal from session entries, in order: the latest goal entry wins; a cleared one clears. */
export function restoreGoal(entries: readonly any[]): Goal | undefined {
	let goal: Goal | undefined;
	for (const entry of entries) {
		if (entry?.type !== "custom" || entry.customType !== GOAL_KIND) continue;
		const data = entry.data;
		if (!data || data.cleared === true) {
			goal = undefined;
			continue;
		}
		if (typeof data.goalId !== "string" || typeof data.objective !== "string") continue;
		if (!["active", "paused", "blocked", "complete"].includes(data.status)) continue;
		goal = {
			goalId: data.goalId,
			objective: data.objective,
			status: data.status,
			laps: typeof data.laps === "number" ? data.laps : 0,
			updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : 0,
			...(typeof data.reason === "string" ? { reason: data.reason } : {}),
			...(typeof data.since === "number" ? { since: data.since } : {}),
			...(typeof data.owner === "string" ? { owner: data.owner } : {}),
		};
	}
	return goal;
}

/** The goal with a new status (and reason, or none). */
export function withStatus(goal: Goal, status: GoalStatus, reason: string | undefined, now: number): Goal {
	const next: Goal = { ...goal, status, updatedAt: now };
	if (reason) next.reason = reason;
	else delete next.reason;
	return next;
}

/** What one lap did, as the loop sees it at the boundary. */
export interface Lap {
	/** The run ended in a model error (after Pi's own retries). */
	failed: boolean;
	/** Tool calls in the lap. */
	tools: number;
	/** The model called goal_update in the lap. */
	updated: boolean;
}

/** The loop's consecutive-lap counters. */
export interface LapCounters {
	failed: number;
	idle: number;
}

/**
 * Counts one finished lap of an active goal. Returns the reason to end the goal as blocked, or
 * undefined to continue. Laps skipped because tasks were running are never counted.
 */
export function countLap(counters: LapCounters, lap: Lap): string | undefined {
	counters.failed = lap.failed ? counters.failed + 1 : 0;
	if (counters.failed >= MAX_FAILED_LAPS) {
		counters.failed = 0;
		counters.idle = 0;
		return `${MAX_FAILED_LAPS} model errors in a row`;
	}
	counters.idle = !lap.failed && lap.tools === 0 && !lap.updated ? counters.idle + 1 : 0;
	if (counters.idle >= MAX_IDLE_LAPS) {
		counters.idle = 0;
		return `no tool calls in ${MAX_IDLE_LAPS} turns in a row`;
	}
	return undefined;
}

/** A one-line summary for `/goal` and the status line. */
export function describe(goal: Goal | undefined): string {
	if (!goal) return "No goal. /goal <objective> sets one.";
	const reason = goal.reason ? `: ${goal.reason}` : "";
	return `Goal (${goal.status}${goal.laps ? `, ${goal.laps} lap${goal.laps === 1 ? "" : "s"}` : ""}${reason}): ${goal.objective}`;
}
