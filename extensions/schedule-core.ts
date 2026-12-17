// Pi-free rules of mypi's scheduled prompts (schedule.ts): 5-field cron in the local time zone, as
// Claude Code's CronCreate takes it, and the next run after a time. Design: docs/scheduled-prompts.md.

/** A parsed cron expression: the allowed values of each field, and whether the day fields were restricted. */
export interface Cron {
	minutes: Set<number>;
	hours: Set<number>;
	days: Set<number>;
	months: Set<number>;
	weekdays: Set<number>;
	/**
	 * Vixie cron's rule: when both day fields are restricted (neither starts with "*"), a day matching
	 * either runs; otherwise a day must match both.
	 */
	daysRestricted: boolean;
	weekdaysRestricted: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const FIELDS = [
	{ name: "minute", min: 0, max: 59 },
	{ name: "hour", min: 0, max: 23 },
	{ name: "day of month", min: 1, max: 31 },
	{ name: "month", min: 1, max: 12, names: MONTHS, base: 1 },
	{ name: "day of week", min: 0, max: 7, names: WEEKDAYS, base: 0 },
] as const;

/** Parses one field into its values; throws an Error naming the field for anything invalid. */
function parseField(text: string, field: (typeof FIELDS)[number]): Set<number> {
	const values = new Set<number>();
	const value = (word: string) => {
		const names = "names" in field ? field.names : undefined;
		const named = names?.indexOf(word.toLowerCase()) ?? -1;
		if (named >= 0) return named + ("base" in field ? field.base : 0);
		if (!/^\d+$/.test(word)) throw new Error(`invalid ${field.name} "${word}"`);
		const number = Number(word);
		if (number < field.min || number > field.max) throw new Error(`${field.name} ${number} is outside ${field.min}-${field.max}`);
		return number;
	};
	for (const part of text.split(",")) {
		const [range, stepText, extra] = part.split("/");
		if (extra !== undefined || range === "") throw new Error(`invalid ${field.name} "${part}"`);
		let step = 1;
		if (stepText !== undefined) {
			if (!/^\d+$/.test(stepText) || Number(stepText) === 0) throw new Error(`invalid step in ${field.name} "${part}"`);
			step = Number(stepText);
		}
		let from: number;
		let to: number;
		if (range === "*") [from, to] = [field.min, field.max];
		else if (range.includes("-")) {
			const [a, b, more] = range.split("-");
			if (more !== undefined) throw new Error(`invalid ${field.name} "${part}"`);
			[from, to] = [value(a), value(b)];
			if (from > to) throw new Error(`invalid range in ${field.name} "${part}"`);
		} else {
			from = value(range);
			// "5/15" runs from 5 to the end of the field, as in Vixie cron.
			to = stepText === undefined ? from : field.max;
		}
		for (let each = from; each <= to; each += step) values.add(each);
	}
	return values;
}

/** Parses a 5-field cron expression; throws an Error saying what is wrong. */
export function parseCron(text: string): Cron {
	const parts = text.trim().split(/\s+/);
	if (parts.length !== 5 || parts[0] === "") throw new Error(`cron needs 5 fields (minute hour day-of-month month day-of-week), got ${parts[0] === "" ? 0 : parts.length}`);
	const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]));
	// 7 is Sunday too.
	if (weekdays.delete(7)) weekdays.add(0);
	return { minutes, hours, days, months, weekdays, daysRestricted: !parts[2].startsWith("*"), weekdaysRestricted: !parts[4].startsWith("*") };
}

/** How far ahead the next run is looked for: past any leap day that also has to fall on a weekday. */
const SEARCH_DAYS = 366 * 8;

/**
 * The first minute strictly after `after` that `cron` matches, in the local time zone, or undefined if
 * none comes within eight years (such as February 30). A local time that a daylight-saving change
 * skips does not run; one it repeats runs once, at its first occurrence.
 */
export function nextRun(cron: Cron, after: Date): Date | undefined {
	// The next whole minute, counted in epoch time: local-time setters resolve a time in an hour that a
	// daylight-saving change repeats to its FIRST occurrence, which moved `start` an hour back and made a
	// past run due again, over and over, until the clock passed it.
	const start = new Date((Math.floor(after.getTime() / 60_000) + 1) * 60_000);
	const sorted = (values: Set<number>) => [...values].sort((a, b) => a - b);
	const hours = sorted(cron.hours);
	const minutes = sorted(cron.minutes);
	const day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
	for (let index = 0; index < SEARCH_DAYS; index++, day.setDate(day.getDate() + 1)) {
		if (!cron.months.has(day.getMonth() + 1)) continue;
		const byDate = cron.days.has(day.getDate());
		const byWeekday = cron.weekdays.has(day.getDay());
		const matches = cron.daysRestricted && cron.weekdaysRestricted ? byDate || byWeekday : byDate && byWeekday;
		if (!matches) continue;
		for (const hour of hours) {
			for (const minute of minutes) {
				const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
				// Skipped by a daylight-saving change: the Date moved to another local time.
				if (at.getHours() !== hour || at.getMinutes() !== minute || at.getDate() !== day.getDate()) continue;
				if (at.getTime() >= start.getTime()) return at;
			}
		}
	}
	return undefined;
}

/** A local time as the model and the user read it: "Mon 2026-12-14 09:03". */
export function localTime(at: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${WEEKDAYS[at.getDay()].replace(/^./, (c) => c.toUpperCase())} ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** At most this many schedules in a session. */
export const MAX_SCHEDULES = 20;
/** A prompt's longest length, in characters. */
export const MAX_PROMPT = 4000;
/** A recurring schedule's life. */
export const EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

/** A schedule as saved in the session file (`mypi-schedule` entries; the latest per id wins). */
export interface ScheduleRecord {
	id: string;
	/** The session that made it: a fork does not adopt it. */
	owner: string;
	cron: string;
	recurring: boolean;
	prompt: string;
	/** Who made it: the user (`/schedule`), or the model (`schedule_create`). */
	by: "user" | "model";
	/** The IANA time zone it was made in. */
	zone: string;
	createdAt: number;
	/** A recurring schedule's end. */
	expiresAt?: number;
	/** The next run, in ms; undefined once removed. */
	next?: number;
	removed?: boolean;
}

/** What one delivery of a schedule says, and whether it is the schedule's last. */
export interface Delivery {
	record: ScheduleRecord;
	/** The occurrence delivered: the latest one due. */
	due: number;
	last: boolean;
}

/** The time zone of this process. */
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// The model-facing text, reviewed by Claude Sonnet, Claude Fable, GPT and Gemini; change it with the same care.
export const CREATE_DESCRIPTION = `Schedule a prompt that starts a turn in this session later, once or repeatedly: to check back on long-running work outside this session (a job submitted to a cluster, a CI run, a deploy), to do something at a set time, or for a recurring check. Do not use it to wait for a background command or subagent: its end message arrives by itself. For a recurring check, pick an interval that fits how fast the work changes, and delete the schedule with task_stop once it is no longer needed. cron uses the local time zone (named in <date>), such as "30 14 15 12 *" with recurring false for once on December 15 at 14:30, or "*/30 * * * *" with recurring true for every 30 minutes. <date> has no clock time: for a relative time such as "in 30 minutes", run the date command first. The result gives the current time and the next run; if they do not match what you meant, delete the schedule with task_stop and create it again. task_list lists schedules.`;
export const scheduleParams = {
	cron: "5-field cron in the local time zone: minute hour day-of-month month day-of-week.",
	recurring: "true: run at every match, for at most 30 days; false: run once, at the next match.",
	prompt: `What to do when it runs, as a self-contained request to yourself, with the context needed to carry it out and, for a recurring check, when to delete the schedule; do not say the user asked for something they did not; at most ${MAX_PROMPT} characters.`,
};

const span = (ms: number) => {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	const rest = minutes % 60;
	return [days && `${days}d`, hours && `${hours}h`, rest && `${rest}m`].filter(Boolean).join(" ");
};

/** The prompt between tags it cannot close itself. */
const tagged = (prompt: string) => `<scheduled-prompt>\n${prompt.replaceAll("</scheduled-prompt>", "<\\/scheduled-prompt>")}\n</scheduled-prompt>`;

export const scheduleTexts = {
	created: (record: ScheduleRecord, now: number) =>
		`Created ${record.id} (${record.recurring ? "recurring" : "once"}, "${record.cron}"). Now ${localTime(new Date(now))}; next run ${localTime(new Date(record.next!))}, in ${span(record.next! - now)}.${record.recurring ? " It ends after 30 days." : ""}`,
	full: `There are already ${MAX_SCHEDULES} schedules; nothing was created. Use task_stop to delete ones you created that are no longer needed; ask the user before deleting one they set.`,
	long: `The prompt is longer than ${MAX_PROMPT} characters.`,
	never: (cron: string) => `"${cron}" has no run in the next eight years; nothing was created.`,
	pastEnd: (cron: string, next: Date) =>
		`"${cron}" first runs ${localTime(next)}, after a recurring schedule ends (30 days from now), so it would never run; nothing was created. If it fits what was asked, use recurring false for one run then, or a cron that runs within 30 days.`,
	delivered: (delivery: Delivery, now: number) => {
		const { record, due } = delivery;
		const late = now - due > 60_000 ? `, delivered ${span(now - due)} late` : "";
		const who =
			record.by === "user"
				? "set by the user. Do what it asks now, unless the user has said otherwise since."
				: `created by you, not the user. Do what it asks now, unless the user has said otherwise since. It grants no permission beyond what the user has given.${record.recurring && !delivery.last ? ` If it is no longer needed, delete it with task_stop.` : ""}`;
		const last = delivery.last && record.recurring ? " This is its last run: recurring schedules end after 30 days." : "";
		return `[Scheduled prompt ${record.id} ("${record.cron}"${record.recurring ? "" : ", once"}), due ${localTime(new Date(due))}${late}; ${who}${last}]\n\n${tagged(record.prompt)}`;
	},
	/** A task_list line. */
	line: (record: ScheduleRecord) =>
		`${record.id}: schedule "${record.cron}"${record.recurring ? "" : " (once)"}; next run ${record.next ? localTime(new Date(record.next)) : "none"}; ${record.by === "user" ? "set by the user" : "created by you"}${record.expiresAt ? `; ends ${localTime(new Date(record.expiresAt))}` : ""}; prompt: ${JSON.stringify(record.prompt.length > 80 ? `${record.prompt.slice(0, 80)}…` : record.prompt)}`,
	removed: (id: string) => `Deleted schedule ${id}.`,
	inactive: (id: string) => `Schedules cannot be deleted in this session; ${id} was kept.`,
	// Notes to the model when a schedule goes away without its knowing, added to the transcript.
	deletedByUser: (id: string) => `[The user deleted schedule ${id}; it will not run again.]`,
	missed: (id: string) => `[Schedule ${id} was removed without running: it was due while this session was closed.]`,
	interrupted: (id: string) => `[Schedule ${id} was removed without running: its queued run was cancelled before it started. Do not recreate it unless the user asks.]`,
	expired: (id: string) => `[Schedule ${id} expired without a last run: recurring schedules last 30 days.]`,
	/** Replaces a delivery that was cancelled while queued (Pi may still deliver a queued follow-up). */
	cancelled: (id: string) => `[This run of scheduled prompt ${id} was cancelled; take no action for it.]`,
};

/** What the user is shown, and what the model is told, when a schedule ends on its own. */
export interface Notice {
	user: string;
	model?: string;
}

/** User-side notices (`ui.notify`: the TUI, or an RPC host's `notify` request). */
export const scheduleNotices = {
	created: (record: ScheduleRecord) =>
		`The model scheduled ${record.id} (${record.recurring ? "recurring" : "once"}, "${record.cron}", local time), next run ${localTime(new Date(record.next!))}; /tasks stop ${record.id} deletes it.\n${record.prompt}`,
	missed: (record: ScheduleRecord) => `Schedule ${record.id} was due at ${localTime(new Date(record.next!))} while this session was closed; it was removed without running: ${record.prompt.slice(0, 80)}`,
	expired: (id: string) => `Schedule ${id} ended (30 days).`,
	dropped: (id: string, last: boolean) => (last ? `Schedule ${id}'s last run was dropped by the interrupt; it has ended.` : `Schedule ${id}'s run was dropped by the interrupt; it was removed.`),
	zone: (from: string, to: string) => `Schedules made in ${from} now follow this session's time zone, ${to}.`,
	unsaved: (id: string) => `Pi saves this session with its first message: quitting before then loses schedule ${id}.`,
};

export interface ScheduleHooks {
	persist(record: ScheduleRecord): void;
	now(): number;
	/** Tells the user and the model of a schedule that ended while the process was suspended. */
	notice?(notice: Notice): void;
}

/** The schedules of a session: creation, restore, what is due, and what a delivery or a drop does. */
export class Schedules {
	private records = new Map<string, ScheduleRecord>();
	private counter = 0;
	/** Ids whose delivery is queued and not yet in the transcript, with the occurrence delivered. */
	private inFlight = new Map<string, Delivery>();

	private readonly hooks: ScheduleHooks;

	constructor(hooks: ScheduleHooks) {
		this.hooks = hooks;
	}

	owner = "";

	/**
	 * Rebuilds from saved records (in the order saved). `active` (the TUI) also brings them up to date: a recurring schedule
	 * moves to its next future run, and a one-shot that passed or a recurring one that ended is removed.
	 * Returns what the user should be told.
	 */
	restore(saved: ScheduleRecord[], active: boolean): Notice[] {
		this.records.clear();
		this.inFlight.clear();
		this.counter = 0;
		const notices: Notice[] = [];
		const now = this.hooks.now();
		const zone = localZone();
		const zones = new Set<string>();
		// The latest record of each id wins.
		const latest = new Map<string, ScheduleRecord>();
		for (const record of saved) latest.set(record.id, record);
		for (const record of latest.values()) {
			this.counter = Math.max(this.counter, Number(record.id.slice(1)) || 0);
			if (record.removed) continue;
			const current = { ...record };
			this.records.set(current.id, current);
			if (!active) continue;
			if (current.zone !== zone) zones.add(current.zone);
			if (current.expiresAt !== undefined && current.expiresAt <= now) {
				notices.push({ user: scheduleNotices.expired(current.id), model: scheduleTexts.expired(current.id) });
				this.remove(current.id);
				continue;
			}
			if (current.next === undefined || current.next > now) continue;
			if (!current.recurring) {
				notices.push({ user: scheduleNotices.missed(current), model: scheduleTexts.missed(current.id) });
				this.remove(current.id);
				continue;
			}
			this.advance(current, now);
		}
		if (active) {
			for (const from of zones) notices.push({ user: scheduleNotices.zone(from, zone) });
			// A recurring schedule's next run moves to this zone's clock; a one-shot keeps its moment.
			for (const record of [...this.records.values()]) {
				if (record.zone === zone) continue;
				if (record.recurring && record.next !== undefined) this.advance({ ...record, zone }, now);
				else this.save({ ...record, zone });
			}
		}
		return notices;
	}

	/** Checks a new schedule; returns it unsaved (no id yet), or throws with what is wrong. */
	draft(input: { cron: string; recurring: boolean; prompt: string; by: "user" | "model" }): ScheduleRecord {
		if (this.list().length >= MAX_SCHEDULES) throw new Error(scheduleTexts.full);
		if (input.prompt.length > MAX_PROMPT) throw new Error(scheduleTexts.long);
		if (!input.prompt.trim()) throw new Error("The prompt is empty.");
		const now = this.hooks.now();
		const next = nextRun(parseCron(input.cron), new Date(now));
		if (!next) throw new Error(scheduleTexts.never(input.cron));
		if (input.recurring && next.getTime() >= now + EXPIRY_MS) throw new Error(scheduleTexts.pastEnd(input.cron, next));
		return {
			id: "",
			owner: this.owner,
			cron: input.cron.trim().split(/\s+/).join(" "),
			recurring: input.recurring,
			prompt: input.prompt,
			by: input.by,
			zone: localZone(),
			createdAt: now,
			expiresAt: input.recurring ? now + EXPIRY_MS : undefined,
			next: next.getTime(),
		};
	}

	/** Saves a draft under a new id, timed from now. */
	add(draft: ScheduleRecord): ScheduleRecord {
		if (this.list().length >= MAX_SCHEDULES) throw new Error(scheduleTexts.full);
		const now = this.hooks.now();
		const next = nextRun(parseCron(draft.cron), new Date(now));
		if (!next) throw new Error(scheduleTexts.never(draft.cron));
		if (draft.recurring && next.getTime() >= now + EXPIRY_MS) throw new Error(scheduleTexts.pastEnd(draft.cron, next));
		const record = { ...draft, id: `s${++this.counter}`, createdAt: now, expiresAt: draft.recurring ? now + EXPIRY_MS : undefined, next: next.getTime() };
		this.save(record);
		return record;
	}

	get(id: string) {
		return this.records.get(id);
	}

	list(): ScheduleRecord[] {
		return [...this.records.values()];
	}

	/** Deletes a schedule; false if there is none by that id. */
	remove(id: string): boolean {
		const record = this.records.get(id);
		if (!record) return false;
		this.records.delete(id);
		this.inFlight.delete(id);
		this.hooks.persist({ ...record, next: undefined, removed: true });
		return true;
	}

	/**
	 * The schedules due now and not already queued, each at its latest due occurrence, marked queued.
	 */
	takeDue(): Delivery[] {
		const now = this.hooks.now();
		const due: Delivery[] = [];
		for (const record of this.records.values()) {
			if (this.inFlight.has(record.id) || record.next === undefined) continue;
			// Ended while the process was suspended, or before its next run came (a first run past the 30
			// days): checked before that run's time, or it would outlive its end.
			if (record.expiresAt !== undefined && record.expiresAt <= now) {
				this.remove(record.id);
				this.hooks.notice?.({ user: scheduleNotices.expired(record.id), model: scheduleTexts.expired(record.id) });
				continue;
			}
			if (record.next > now) continue;
			const cron = parseCron(record.cron);
			// The latest occurrence that is due: earlier ones collapse into it.
			let latest = record.next;
			for (let step = 0, at = nextRun(cron, new Date(latest)); at && at.getTime() <= now && step < 10_000; step++, at = nextRun(cron, at)) latest = at.getTime();
			const following = record.recurring ? nextRun(cron, new Date(now)) : undefined;
			const last = !record.recurring || !following || (record.expiresAt !== undefined && following.getTime() >= record.expiresAt);
			const delivery = { record, due: latest, last };
			this.inFlight.set(record.id, delivery);
			due.push(delivery);
		}
		return due;
	}

	/** Ids queued and not yet seen in the transcript. */
	queued(): string[] {
		return [...this.inFlight.keys()];
	}

	/** A delivery reached the transcript: a last one ends the schedule, any other moves it on. */
	delivered(id: string): void {
		const delivery = this.inFlight.get(id);
		if (!delivery) return;
		this.inFlight.delete(id);
		const record = this.records.get(id);
		if (!record) return;
		if (delivery.last) this.remove(id);
		else this.advance(record, this.hooks.now());
	}

	/** A queued delivery was dropped (Esc): skipped. Returns a notice when that ended the schedule. */
	dropped(id: string): Notice | undefined {
		const delivery = this.inFlight.get(id);
		if (!delivery) return undefined;
		this.inFlight.delete(id);
		const record = this.records.get(id);
		if (!record) return undefined;
		if (delivery.last) {
			this.remove(id);
			return { user: scheduleNotices.dropped(id, record.recurring), model: scheduleTexts.interrupted(id) };
		}
		this.advance(record, this.hooks.now());
		return undefined;
	}

	/** When the next schedule is due, in ms, or undefined when none is waiting. */
	nextDue(): number | undefined {
		let next: number | undefined;
		for (const record of this.records.values()) {
			if (this.inFlight.has(record.id) || record.next === undefined) continue;
			// Woken at its end too, if that comes first, so takeDue can end it.
			const at = record.expiresAt !== undefined ? Math.min(record.next, record.expiresAt) : record.next;
			if (next === undefined || at < next) next = at;
		}
		return next;
	}

	/** Moves a recurring schedule to its first run after `now`, or ends it if that is past its expiry. */
	private advance(record: ScheduleRecord, now: number) {
		const next = nextRun(parseCron(record.cron), new Date(now));
		if (!next || (record.expiresAt !== undefined && next.getTime() >= record.expiresAt)) {
			this.remove(record.id);
			return;
		}
		this.save({ ...record, next: next.getTime() });
	}

	private save(record: ScheduleRecord) {
		this.records.set(record.id, record);
		this.hooks.persist(record);
	}
}
