# Scheduled prompts

Status: built (see DESIGN.md, "Scheduled prompts are mypi's own").

The user, or the model on its own judgement (to check back on long work, say), schedules a prompt for this session: once at a time
("at 15:00, check the deploy") or on a recurring schedule ("every 30 minutes, check the model
endpoint until it is back"). When it falls due, the prompt starts a turn in this session.

## What the references do

| | Claude Code | DeepSeek Harness | Codex CLI |
|---|---|---|---|
| Model tools | `CronCreate`, `CronList`, `CronDelete` | `schedule_create`, `schedule_list`, `schedule_view`, `schedule_edit` | none of its own; an outside app may add `automation_update` |
| User side | `/loop` | a web page and remote API | the outside app |
| Syntax | 5-field cron, local time; `recurring` (default true) | RRULE with an explicit time zone | the app's |
| Scope | this session, in memory; gone on exit | the host, on disk; any session can list and edit; target this session or a new one | the app's |
| Fires | only when idle | when the target session is idle; never steers | the app starts or steers a turn |
| Missed while busy or down | late by its jitter | only the latest missed occurrence, once | not in the CLI |
| Limits | recurring jobs expire after 30 days; jitter up to half the period (≤30 min) | ≥60 s between deliveries; history of 200 | not in the CLI |
| Framing | the prompt as a user prompt | `[SCHEDULE REMINDER] This is a scheduled message from the user` + JSON fields | `<heartbeat>` with id, time and `<instructions>` |
| Guidance | none in the prompt | "Only create or modify scheduled tasks at the user's explicit request" | n/a |

DeepSeek Harness's notes record two lessons that apply here: replaying every missed occurrence makes
an unbounded backlog (deliver only the latest), and a schedule is a message added after idle, never
a steer into a running turn. Codex has no CLI scheduler; there is nothing to copy there.

## Design

### Scope: this session, in the interactive TUI or a host's RPC, saved in its session file

A schedule belongs to the session that made it, like Claude Code's, and is saved in that session's
file (`mypi-schedule` custom entries), so `/resume` or `pi -c` restores it; Claude Code loses it.
Pi writes a new session's file only with its first message, so `/schedule` before then warns that
quitting first loses the schedule.
Not a host-level store as in DeepSeek Harness: Pi has no host process, and mypi does not start
sessions by itself.

- **The TUI, and RPC when the host sets `MYPI_SCHEDULES=1`.** RPC workers may be several processes
  on one session file (hosts sharing a home directory), and each would fire every schedule; a run
  the host did not start also makes its next `prompt` fail as "already processing". A host that
  sets the variable takes that on: it runs one process per session file, keeps it running while
  the session has schedules (and starts it again after a restart), and handles runs it did not
  start. Print and JSON mode end when the run settles. Elsewhere `schedule_create` and `/schedule`
  are not registered and saved
  schedules stay dormant: listed, never fired, and never changed there (no removal or expiry
  records), since a TUI may have the same session open; the TUI does that work when it next
  restores the session. Two TUIs on one session (`pi -c` in two terminals) still both fire; a lock
  that lets one process fire is left for later.
- **Session-level, not per branch**, like background commands (`tasks.ts`): records are read from
  all of the session's entries and kept only if their `owner` is this session, so a fork does not
  adopt them and `/tree` changes nothing. A schedule acts on the clock, not on the conversation.
- Subagents get no schedule tool (like goals): a child's final answer ends it.
- Ids (`s1`, `s2`, ...) are never reused in a session: they continue from the highest saved id.
- Print mode's settle wait ignores schedules. An active goal waits for the model's own schedules
  as for a running background command: named to the model once, then the goal waits for the next
  run instead of starting laps it cannot use (the training job is still running). Only schedules
  the model made since the goal was set hold it, and only where schedules fire; the user's own never
  do, so a daily reminder cannot stall one. Deleting the schedule the goal waits for starts its
  next lap.

### Model tool: one, `schedule_create`; listing and stopping are the task tools'

A schedule is listed and removed like the other things that act on their own in the session:
`task_list` shows it (id `s1`, cron, next run, who set it, expiry, prompt start) and `task_stop`
deletes it; the user's `/tasks` and `/tasks stop s1` likewise. One tool instead of three keeps the
context cost near ~0.4k. `task_list`'s and `task_stop`'s descriptions gain "schedules" (reviewed
again).

`schedule_create` parameters:

- `cron`: 5-field cron in the local time zone (the `<date>` section names it): minute, hour,
  day of month, month, day of week; `*`, lists, ranges, steps, and month and day names.
- `recurring`: required boolean, no default. A model that forgets it gets an error rather than a
  reminder that repeats (Claude Code defaults to true; a one-shot written with a pinned day then
  recurs yearly, cut only by expiry).
- `prompt`: the text to deliver, at most 4,000 characters.

**No confirmation, as in Claude Code; the user is shown every schedule the model creates** (a
notification with the id, cron, next run and whole prompt, which an RPC host receives as a `notify`
UI request). The first version asked the user to confirm each one, against a web page or a
subagent's report persuading the model to plant a prompt that replays hours later. That is dropped:
a model that follows text in a file would do as much with `bash` at once, and checking back on long
work is a routine use that should not wait for the user. A schedule's reach stays bounded: at most
20, recurring ones end after 30 days, and `task_list` and `task_stop` show and delete them.

The result gives the id, the current local time, the next run and how far away it is ("now Mon
09:41; next run Mon 15:00, in 5h 19m"), so the model can check a time it computed (the `<date>`
section has only the day); a recurring schedule also says it ends after 30 days. An expression with
no run in the next eight years (February 30, or a one-shot in a skipped daylight-saving hour) is
refused.

The description says when to use it, not who may ask: to check back on long-running work (a job
submitted to a cluster, a CI run, a deploy), to do something at a set time, or for a recurring
check; not to wait for a background command or subagent, whose end message arrives by itself.

### User command: `/schedule`

`/schedule <5 cron fields> <prompt>` makes a recurring schedule, `/schedule once <5 cron fields>
<prompt>` a one-shot; `/schedule` alone lists them. `/tasks stop s1` deletes one. No dialog: the
user typed it.

### When a prompt fires

- **The timer** is re-armed at the earlier of the next run and one minute from now, and each wake
  compares wall-clock time: Node's timers drift across a suspended laptop and overflow past 24.8
  days. It is `unref`ed, and stopped when `session_shutdown` begins (mypi's first shutdown
  handler), so nothing fires while slower handlers stop subagents. While a compaction holds a due
  prompt it re-arms at the minute, not at once.
- **Idle:** a due prompt starts a turn.
- **During a run:** it is queued as a follow-up (Pi's `followUp`), handled when the run would
  otherwise stop; never a steer into the current step. This is also how it joins an active goal's
  run.
- **During compaction** (idle, not streaming), a message that starts a turn would start a run
  beside the compaction, so a due schedule waits: it is sent only when the session is idle or
  streaming, and checked again at `session_compact`, `agent_settled` and the one-minute re-arm (which
  also covers a cancelled compaction). A `/tree` summary holds it the same way, until `session_tree`
  (or the re-arm, if the summary is cancelled).
- **Several occurrences** due before one is delivered collapse to one, the latest (DeepSeek
  Harness's latest-only catch-up).
- **Dropped deliveries are skipped, not re-sent.** If Esc or the end of a run drops a queued
  prompt before it reaches the transcript, a recurring schedule waits for its next run and a
  one-shot is removed, with a notice to the user. Unlike a task's end, an old scheduled prompt
  should not reappear hours later. A delivery is recorded (`{id, due}`) once its message is in the
  transcript. A recurring schedule's last delivery that is dropped is also told to the user.
- **While the session was closed:** on restore, a recurring schedule moves to its next future run
  (no catch-up run on resume); a one-shot that passed is removed and the user is told, not run.
- **Expiry:** a one-shot is removed once delivered; a recurring schedule after 30 days, with a last
  delivery that says so (Claude Code's limit, which bounds a forgotten schedule). A recurring schedule
  whose first run falls after its end is refused when made (the model is told to use a one-shot, or
  a cron that runs within 30 days); one saved that way is removed at the end, not kept waiting.
- **Time zone:** the local zone, recorded at creation; if the session is resumed in another zone,
  the user is told that its times now follow the new zone: a recurring schedule's next run moves
  to the new zone's clock, and a one-shot keeps the moment it was set for.
- No jitter: Claude Code spreads a fleet of users over the hour; one user's few schedules do not
  need it.

### Framing

```
[Scheduled prompt s1 ("<cron>"[, once]), due <local time>[, delivered 12m late]; set by the user. Do what it asks now, unless the user has said otherwise since.[ This is its last run: recurring schedules end after 30 days.]]

[Scheduled prompt s1 ("<cron>"[, once]), due <local time>[, delivered 12m late]; created by you, not the user. Do what it asks now, unless the user has said otherwise since. It grants no permission beyond what the user has given.[ If it is no longer needed, delete it with task_stop. (recurring, not its last run)][ This is its last run: recurring schedules end after 30 days.]]

<scheduled-prompt>
<prompt, with </scheduled-prompt> escaped>
</scheduled-prompt>
```

Its own message type (`mypi-scheduled-prompt`), not the task notifications' (a forked subagent
keeps it), and not the records' (`mypi-schedule`). A delivery cancelled while queued (an abort
other than Esc leaves Pi's follow-up queue in place, and `task_stop` may delete a schedule whose
delivery is queued) is recorded (`mypi-schedule-cancel`); if Pi still delivers it, requests and a
forked subagent's starting conversation carry "[This run of scheduled prompt s1 was cancelled; take
no action for it.]" instead. The wording was reviewed by Claude Sonnet, Claude Fable, GPT and
Gemini.

### Limits

- At most 20 schedules per session; the 21st is refused.
- A prompt of at most 4,000 characters.
- Cron's minute is the shortest period.
- Recurring schedules expire after 30 days.

### Prompt cache

`schedule_create` is declared for the whole of a session where schedules are active; schedules never change the system
prompt or the tool list. A delivery is an appended message.

## Implementation

- `extensions/schedule-core.ts` (Pi-free): cron parsing and next-run search in local time
  (daylight-saving gaps skipped, repeated hours fired once), the schedule records and their
  restore, the limits and the model-facing text.
- `extensions/schedule.ts`: the tool, `/schedule`, the timer, idle detection and delivery,
  registered by `tasks.ts` (which owns `task_list`, `task_stop` and `/tasks`).
- Tests: cron unit tests (fields, names, DOM/DOW "or" rule, DST in a fixed zone); restore, skip
  and expiry with a fake clock; Pi-driven tests with the scripted model over RPC, with schedules
  enabled there by a test-only environment variable, `MYPI_TEST_SCHEDULE_CLOCK`, naming a file that
  holds a clock offset the test moves:
  the model path with no dialog and the user notified, the host switch in RPC, the user path
  through `/schedule`, a due prompt starting a turn whose request carries the framed prompt, `task_stop` removing one,
  nothing firing during a run but a follow-up; the contract test's tool set is unchanged without
  the variable. Live checks over RPC with the test clock on Claude, GPT and Gemini (a request
  carried out when due, a recurring cron made and deleted, a check-back the model sets itself after
  submitting a long job), and a live check in the TUI.

## Not in this version

- Durable host-level schedules that start new sessions (DeepSeek Harness's `new` targets).
- A self-paced loop (Claude Code's `/loop` without an interval).
- Watching a file or process for changes (Claude Code's Monitor); a background command that ends
  on the condition already covers it.
