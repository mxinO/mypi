// extensions/schedule-core.ts: cron parsing and the next run in the local time zone.
process.env.TZ = "America/New_York";
import assert from "node:assert/strict";
import { test } from "node:test";
import { localTime, nextRun, parseCron } from "../extensions/schedule-core.ts";

/** The next run after a local time, as a local time string. */
const next = (cron, after) => {
	const at = nextRun(parseCron(cron), new Date(after));
	return at && localTime(at);
};

test("fields: lists, ranges, steps, names, and 7 as Sunday", () => {
	const cron = parseCron("*/15 9-17/4 1,15 jan-mar MON-fri");
	assert.deepEqual([...cron.minutes], [0, 15, 30, 45]);
	assert.deepEqual([...cron.hours], [9, 13, 17]);
	assert.deepEqual([...cron.days], [1, 15]);
	assert.deepEqual([...cron.months], [1, 2, 3]);
	assert.deepEqual([...cron.weekdays], [1, 2, 3, 4, 5]);
	assert.deepEqual([...parseCron("0 0 * * 7").weekdays], [0]);
	assert.deepEqual([...parseCron("5/20 * * * *").minutes], [5, 25, 45]);
});

test("invalid expressions say what is wrong", () => {
	assert.throws(() => parseCron("* * * *"), /cron needs 5 fields .*got 4/);
	assert.throws(() => parseCron(""), /got 0/);
	assert.throws(() => parseCron("60 * * * *"), /minute 60 is outside 0-59/);
	assert.throws(() => parseCron("* * 0 * *"), /day of month 0 is outside 1-31/);
	assert.throws(() => parseCron("*/0 * * * *"), /invalid step/);
	assert.throws(() => parseCron("5-1 * * * *"), /invalid range/);
	assert.throws(() => parseCron("* * * foo *"), /invalid month "foo"/);
	assert.throws(() => parseCron("1,,2 * * * *"), /invalid minute/);
});

test("the next run is strictly after the given time, in local time", () => {
	assert.equal(next("*/5 * * * *", "2026-12-14T09:03:30"), "Mon 2026-12-14 09:05");
	assert.equal(next("*/5 * * * *", "2026-12-14T09:05:00"), "Mon 2026-12-14 09:10");
	assert.equal(next("3 9 * * 1-5", "2026-12-12T10:00"), "Mon 2026-12-14 09:03", "a Saturday skips to Monday");
	assert.equal(next("0 0 1 1 *", "2026-12-14T00:00"), "Fri 2027-01-01 00:00", "across a year");
	assert.equal(next("0 12 29 2 *", "2026-03-01T00:00"), "Tue 2028-02-29 12:00", "a leap day");
	assert.equal(next("0 0 30 2 *", "2026-01-01T00:00"), undefined, "a day that never comes");
});

test("day of month and day of week: either, when both are restricted", () => {
	// The 15th or any Friday.
	assert.equal(next("0 8 15 * fri", "2026-12-12T00:00"), "Tue 2026-12-15 08:00");
	assert.equal(next("0 8 15 * fri", "2026-12-15T09:00"), "Fri 2026-12-18 08:00");
	// Only one restricted: it alone decides.
	assert.equal(next("0 8 * * fri", "2026-12-12T00:00"), "Fri 2026-12-18 08:00");
});

test("daylight saving: a skipped time does not run, a repeated one runs once", () => {
	// New York skips 02:00-03:00 on 2027-03-14 and repeats 01:00-02:00 on 2027-11-07.
	assert.equal(next("30 2 * * *", "2027-03-13T12:00"), "Mon 2027-03-15 02:30");
	const first = nextRun(parseCron("30 1 * * *"), new Date("2027-11-06T12:00"));
	assert.equal(localTime(first), "Sun 2027-11-07 01:30");
	const second = nextRun(parseCron("30 1 * * *"), first);
	assert.equal(localTime(second), "Mon 2027-11-08 01:30", "the repeated 01:30 does not run again");
});
