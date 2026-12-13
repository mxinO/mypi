// Pi-free rules of mypi's scheduled prompts (schedule.ts): 5-field cron in the local time zone, as
// Claude Code's CronCreate takes it, and the next run after a time. Design: docs/scheduled-prompts.md.

/** A parsed cron expression: the allowed values of each field, and whether the day fields were restricted. */
export interface Cron {
	minutes: Set<number>;
	hours: Set<number>;
	days: Set<number>;
	months: Set<number>;
	weekdays: Set<number>;
	/** Cron's rule: when both day of month and day of week are restricted, a day matching either runs. */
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
	return { minutes, hours, days, months, weekdays, daysRestricted: parts[2] !== "*", weekdaysRestricted: parts[4] !== "*" };
}

/** How far ahead the next run is looked for: past any leap day that also has to fall on a weekday. */
const SEARCH_DAYS = 366 * 8;

/**
 * The first minute strictly after `after` that `cron` matches, in the local time zone, or undefined if
 * none comes within eight years (such as February 30). A local time that a daylight-saving change
 * skips does not run; one it repeats runs once, at its first occurrence.
 */
export function nextRun(cron: Cron, after: Date): Date | undefined {
	const start = new Date(after.getTime());
	start.setSeconds(0, 0);
	start.setMinutes(start.getMinutes() + 1);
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
	/** Who made it: the user (`/schedule`), or the model with the user's approval. */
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
