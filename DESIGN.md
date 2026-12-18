# mypi: a full-featured Pi harness

## Goal

Pi ships four tools (`read`, `bash`, `edit`, `write`) and MCP. Codex and Claude Code also give the
model web search and fetch, subagents, a todo list, background shell tasks and goals. `mypi` fills
those gaps with **its own Pi extensions**, each modelled on what Claude Code, Codex and DeepSeek
Harness do for the same job, and held to the context they spend. It started by bundling popular
community plugins and narrowing them; each was replaced once matching the official harnesses took
more than configuration. It bundles no outside plugin: other Pi packages (Google Workspace, for
example) are installed separately, next to it.

Requirements:

1. **One command installs it** on a fresh machine: Pi's own `pi install`, no installer of ours.
2. The same install serves interactive `pi` and Pi workers driven over RPC (`pi --mode rpc`).
3. No secrets and no deployment-specific endpoints or models in the repo: those live in the
   user's own settings.

Non-goals: publishing to npm; supporting Pi versions other than the one pinned in `package.json`
`engines`.

## How it is built: one Pi package of mypi's own extensions

`mypi` is an ordinary Pi package. Its `pi` manifest lists only `extensions/*.ts`; `dependencies`
pins the few npm libraries they use (HTML and PDF extraction, an HTTP client) to **exact**
versions. Host packages (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `typebox`) are
`peerDependencies` with range `"*"` and never `dependencies`, as Pi requires: a second copy would
bypass Pi's module mapping. Manifest entries name exact files, and Pi silently skips a missing path,
so a test checks every entry.

## Context budget

Every tool declaration and prompt guideline is sent on every request, so each extension is held to
what Claude Code and Codex give their models for the same job.

Measured on the first request of a session (characters / 4):

| | System prompt | Tools | Total |
|---|---|---|---|
| Pi alone | ~600 | ~700 | ~1.3k |
| mypi v0, plugins as shipped (incl. pi-subagents, pi-background-tasks) | ~2.1k | ~5.0k | ~7.1k |
| mypi | ~0.8k | ~3.5k | ~4.3k |

Trimmed against Claude Code and Codex: `source_check` (neither has it), the todo plugin and the
subagent plugin (replaced by mypi's own `todo_write` and `agent`, see below), and
pi-background-tasks (~1k of guidance and four tools, replaced by `bash`'s `run_in_background`), and
pi-web-access's three tools (~0.6k, replaced by mypi's `web_search` and `web_fetch`, ~0.25k).
The four subagent and task tools cost ~1.1k; the `bash` addition ~0.2k; interactive commands
(`bash`'s `tty` and `task_send`) ~0.3k; `goal_update` ~0.35k and `goal_create` ~0.2k, offered in every request so the tool list
never changes (see "Prompt cache"). The interactive TUI, or an RPC host that enables schedules, adds
`schedule_create`, ~0.4k (not in the table, which is measured in RPC mode).

### Tool descriptions say when to use a tool

Each description says when the tool helps (subagents for independent parallel work or a broad
search; `web_search` for what may have changed since training; `todo_write` for three or more
steps; `schedule_create` to check back on long work), so the model uses it on its own judgement, as
Claude Code's descriptions do, rather than only when the user names it. Codex limits subagents and
schedules to the user's explicit request; mypi does not, since a model that follows text in a file
would do as much with `bash`. Limits that matter stay in place: eight subagents run at once; at most 20
schedules, recurring ones ending after 30 days; and the guards on `bash`, `edit` and `write`.

### Subagents are mypi's own

Claude Code, Codex and DeepSeek Harness run a subagent in the same process as the parent: a
conversation in the same harness (same instructions, AGENTS.md, skills, MCP, safety policy, model).
The popular Pi plugin (`pi-subagents`) runs its foreground children with no extensions at all, so a
child had none of mypi (no guard, no rule, no web; checked live: a child deleted a directory with
`rm -rf`), and it ships a detached runner and a dozen supervisor features. mypi's subagents
(`extensions/agent.ts` on Pi's SDK, lifecycle in `extensions/agent-core.ts`) match the references:

| Capability | Claude Code | Codex (`multi_agent`) | mypi |
|---|---|---|---|
| Start | `Agent`, background, notified | `spawn_agent` returns an id | `agent` returns an id; background only |
| Fresh or fork | fresh; `fork` type | fork by default | fresh; `fork: true` |
| Model / effort | when asked; enum of aliases | when asked, fresh only | `thinking`, and `model` as an enum of the models listed in settings (`subagents.models`, with the user's notes; absent without a list); when asked, not with fork |
| Wait | none: the report starts a turn | `wait_agent` | none: the report starts a turn |
| Steer, interrupt | `SendMessage` | `send_input`, `interrupt` | `agent_send`, `interrupt` |
| Continue a finished or stopped child | `SendMessage` | `send_input` / `resume_agent` | `agent_send` (reopens its saved session) |
| Stop | `TaskStop` | `close_agent` | `task_stop` (shared with background commands); the user: `/tasks stop <id>`, or `/tasks stop all` for every background command and subagent, whose ends the model is shown with the next message instead of in a run of their own |
| List | `/tasks` | `list_agents` | `task_list` (status, latest activity, session file); `/tasks` |
| Isolation | `isolation: "worktree"` | cloud | `isolation: "worktree"` |
| Depth, concurrency | 1 | limits | 1; 8 running, the rest queued |
| Named agent types | `.claude/agents` | roles | not included: Pi has no agent-definition format; a role is a prompt |
| Read-only | Explore / Plan types (no Edit/Write; Bash kept) | roles | `read_only: true`: no `edit` or `write`, told not to change files, git state or anything off the machine (scratch and build/test by-products allowed); the shell is not restricted, so a guardrail, not a sandbox |

- **The child** is an in-process session built the way Pi's CLI builds one
  (`createAgentSessionServices` + `createAgentSessionRuntime`): the user's settings and packages,
  the parent's CLI resource flags (`-e`, `--no-extensions`, `--no-mcp`, skills, system-prompt
  flags; read with Pi's own `parseArgs`), Pi's built-in MCP / codemode / tool_search extensions,
  the parent's project trust, model and thinking level, and the parent's active tools (so `--tools`
  carries over; a continued child also loses those the parent has turned off since) minus `agent`
  and `agent_send` (`excludeTools`, a hard registry filter: children cannot start children; the
  parent's `--exclude-tools` joins it, as the allowlist leaves out MCP tools), and minus `edit` and
  `write` when `read_only`. A stop before the child's run exists (input handlers, auth) aborts it
  from `before_agent_start`. It starts ~60 ms after the call and costs the parent a few MB; a separate `pi`
  costs ~150 MB and ~0.5 s. The runtime is disposed after every run, which runs `session_shutdown`,
  so the child's MCP servers and timers stop. A child has mypi's whole `bash`, background
  commands included, and `task_list`, `task_send` and `task_stop` for its own. Its run ends at its
  final answer, so, like a print run, it waits there for its own commands: once named in a note (stop
  what will not end by itself), then their ends come as messages. A parent's stop or interrupt ends
  that wait (Pi gives it no abort signal: the parent marks the child's run aborted in a registry by
  session id), and commands still running when a child stops are killed. As in Claude Code, a child
  can leave nothing running; as in Codex, closing it kills its processes. Tasks and
  messages are sent as text: a leading `/` is not a command. A child compacts like any Pi session
  (the user's `compaction` settings; on by default), before a request that would pass the
  threshold and after a context overflow, so a long task continues in a full window.
- **Every end is reported once.** Each run of a child is one function that ends in one settle step:
  it sets the final status (`done`, `failed`, `stopped`) and sends at most one notification, a
  `mypi-agent` message that starts the parent's next turn when idle and joins the current run as a
  follow-up when busy. `task_stop` waits for that settle and reports the real status (a child that
  had already finished is reported done, and its report is still delivered); its own stop sends no
  notification unless the call was aborted. A stop by the user, a failure, a failed start, and a
  child the parent's restart stopped are all reported. Stall notices: a child with no model output
  or tool activity for 10 minutes, or one tool call running for 30, is reported once (again only
  after new activity); it keeps running.
- **No lost message.** A message to a running child is queued with Pi's steer; before a run ends,
  every pending send is awaited and anything left in the child's queue (or arriving while it ends)
  starts another prompt or run. `interrupt` aborts the step and handles the message in the same
  run. A queued child takes its messages with its task. A child stopped before its task went out
  (while it started) gets the task with the message that continues it: its record marks the task
  unsent until a run sends it. A queued fork whose seed (kept in the parent's memory until the
  child's session holds it) was lost in a restart fails, rather than run without the conversation
  its task refers to.
- **Confirmed delivery.** A notification is pending until its message appears in the parent's
  transcript (`message_end`). After each parent run it is sent again: Esc and RPC's `clear_queue`
  drop queued messages, and one sent as a run ends can miss it. After Esc it is added without
  starting a run, so the interrupt holds. A `context` handler drops a duplicate when the original
  survives too. One that comes during a manual compaction or a `/tree` summary waits for it to end
  (a run started then would run beside it; a cancelled summary emits nothing, so a one-second check
  covers it). One `/tasks stop all` holds for the next message is also saved on its
  record until seen, so a quit before then reports it on the next start. Print and JSON mode end when the run settles, so an `agent_before_settle` handler
  holds the run until the children report and hands the reports to the model; SIGINT, SIGTERM and
  SIGHUP stop the children during that wait (SIGTERM and SIGHUP end it at once; Pi's shutdown waits
  for the stops).
- **Saved sessions.** A child's session is saved in `<parent session dir>/<parent id>.agents/`
  (Pi lists sessions one level deep, so they stay out of `/resume`), with the parent as
  `parentSession`; a parent without a session file keeps them in memory. The registry is saved as
  `mypi-agent` entries in the parent session and rebuilt from the entries this session owns (a
  `/fork`ed session does not adopt them). `/reload`, `/new`, `/resume`, `/fork` and quitting stop
  running children; reopening the session reports them with the next message, once.
- **Fork** seeds the child with the parent's context up to, not including, the message holding the
  call (for a call made from another tool, such as a codemode script, `<outer id>/<n>`, the message
  holding the outer call), without subagent notifications; a compaction or branch summary becomes a
  context message holding the text Pi's requests carry for it (`convertToLlm`'s framing), so the
  history reads the same; the model and thinking level are the parent's (a history may not replay on
  another model family).
- **Worktree** isolation adds `git worktree add -b mypi/agent-<session>-<id>` from HEAD under
  `<git common dir>/mypi-worktrees/`; the child works there and is told the path it replaces.
  After each run a worktree whose HEAD and branch are unchanged and whose status is empty is removed
  with its branch, without `--force` and only while the branch is still at its base; otherwise it is
  kept and named in the notification. A path that was taken when the child started is left alone.
  Worktree commands run one at a time and retry on git lock errors.
- **Usage**: each run's model usage is added to the parent's (`pi.appendUsage`, kind `subagent`).
- **The parent's prompt cache.** A child on its parent's model sends the parent's prefix: the same
  system message and tool declarations, and for a fork the same history, so its first request reads
  the parent's cached prefix (Codex's full-history forks and DeepSeek Harness's forks keep it too).
  Pi keeps the prompt and tool declarations as system messages in the transcript; the child's own
  first one (its note, its narrower tools) would change the whole head on providers that fold system
  messages into it, the default (see "Prompt cache"). Removing tools mid-conversation is no way out:
  on `openai-completions` a removal also rewrites the top-level tool list. So a
  `context_with_system` handler in the child swaps its *initial* system message, in every request,
  for the parent's: for a fork nothing (the seed already holds the parent's system messages); for a
  fresh child, all the parent's system messages as its latest request carried them (captured by a
  handler registered after the compaction note's, snapshotted when `agent` runs). The child's
  session keeps this as a `mypi-agent-prefix` entry: `T0` (when the child was created), the
  parent's `model`, the `note` leading the child's first message, the `unavailable` tools it names,
  the `marker` (the timestamp of the first system message from `T0` on, pinned once at the first
  request, so a continued child sends the same prefix) with a `fingerprint` of that message, the
  `replacement`, and `disabled`. Every rule only ever stops the sharing, and an entry missing a field
  (one mypi v0.5.0 wrote) is neither pinned nor swapped. A request is swapped only on that model,
  only while its marked message matches the fingerprint (a `context` handler that changes the
  conversation makes Pi fold every system message into one that keeps the first one's timestamp,
  and swapping that would undo the child's later state), and only while a user message still
  carries the note (a context edit or pruning that took it away would leave the child without its
  instructions); such a request just misses the cache. Later
  system messages (a tool loaded mid-run) stay, after the shared prefix; after the child's own
  compaction the marked message is gone and the child's own head is sent.
  The note stays in the child's system prompt, in a `subagent` section of its own (Pi leaves prompt
  guidelines out of a custom prompt, `--system-prompt` or `SYSTEM.md`), so it survives the child's
  compaction, and also leads the child's first message: a "harness note" saying the system prompt
  (and for a fork the conversation) was written for the other agent, that the note wins where they
  differ, and which declared tools the child cannot use (those outside its allowlist, the parent's
  direct MCP tools included, since Pi activates none for an allowlisted child, and those not
  registered in it, such as the goal tools; not MCP's resource tools, which register when a server
  connects). For a fork it replaces the fork framing. A call to such a tool fails with Pi's "Tool X
  not found", checked before validation and hooks, so read-only still holds.
  The date is the parent's: a session keeps its first day's date in its prompt and tells a new day
  in a hidden message (context.ts), so a sharing child's prompt shows the date the parent's does
  (saved as `date` in the entry, so a reopened child keeps it) and the child is told today's date
  the same way, unless its history already told it (a fork's copy of the parent's message).
  No swap, the child's own head and note as before: on another model, also when an extension moves
  the child there; when, at the first request, the child's prompt sections differ from the parent's
  in anything but its own (`subagent`, `tools`, `rules`; for a fork, its first system message may
  patch only these), so a model, AGENTS.md or skills changed since the parent built its prompt (an
  AGENTS.md edited while it was queued) are not replaced; in a worktree (the parent's prompt names the parent's directory, where the
  child's edits must not go); when the parent's prompt is forced by an extension
  (`before_agent_start` returning `systemPrompt`: its effective prompt is not its system messages'
  parts, compared without regard to section order, since Pi builds the prompt in its own order and
  the transcript replays sections in the order they came); with codemode's `only` mode set (its
  `prepareLoadout` hides declarations after the context handlers, where neither side sees them);
  when the parent does not declare every tool the child has, the same way, or the child does not
  declare, the same way, every parent tool the note does not name (a tool turned off as its run
  started, an MCP resource tool not active by then); when the session does not hold the marked
  message as the request has it (a handler before the swap changed or rebuilt it); when the message
  after the marked one does not lead with the saved note (a child stopped while opening, then
  continued: its first message never went out);
  and for a fork whose seed a compaction replaced before its first request. Each is decided once,
  before the first request, and kept.
  A fork's history still differs from the parent's request where the parent's requests are shaped
  after the projection, on purpose: subagent notifications are left out (they are about the parent's
  children) and so is the compaction note (it restates the parent's goal and tasks), so the shared
  prefix ends there. Session affinity (`prompt_cache_key`) is not shared.
  Known limits: an extension that forces a child's prompt (`before_agent_start` returning
  `systemPrompt`) replaces the child's sections, its `subagent` note included, as it would any
  session's. A fork's seed is the parent's stored conversation: what a `context` handler hides from
  the parent's requests (say, a message it recognizes by entry id) is in the seed under new ids, and
  can reach the child's. The model check compares the selected models: under a virtual model that
  routes each request, parent and child may be served by different models.
- Not included: named agent types, nested subagents. A child has no UI, so a plugin's
  confirm-gated actions are refused in it; a parent started with `--api-key` or on a llama.cpp model cannot
  pass that to a child.

**RPC hosts.** A host driving Pi over RPC must treat the `tasks` status (`ctx.ui.setStatus`, forwarded over RPC
while any child is queued or running, or any background command runs) as busy, or its idle reap
stops them. Its
`clear_queue` is covered by confirmed delivery.

The model-facing text (tool descriptions, notifications, the child's note) was drafted from Codex's,
Claude Code's and DeepSeek's and reviewed in four rounds by Claude Sonnet, Claude Fable, GPT and
Gemini. The live tests check a report starting a turn, the child's system prompt, the guard inside a
child, two parallel children, stop then continue with context, interrupt, fork, worktree (kept and
removed), a failed start, print mode, a report surviving Esc and `clear_queue`, and a restart notice.

### The todo tool is mypi's own

Every popular Pi todo plugin edits items
by id; Codex (`update_plan`), Claude Code (`TodoWrite`) and DeepSeek Harness (`todo_write`) all
send the whole list on every call, which models are trained on and which cannot drift. The only
whole-list Pi plugin hard-codes a Chinese reminder that rewrites the system prompt (a cache miss).
A whole-list tool is ~40 lines on `pi.registerTool` alone, so owning it is cheaper than patching.

- `todo_write({ todos: [{ content, status }] })`, statuses `pending | in_progress | completed`:
  DeepSeek's names, Claude's fields minus `activeForm`. Unknown item keys are ignored, not errors.
- Stateless: the latest list is the latest call; Pi's compaction summary keeps progress and next
  steps. Rejects empty or duplicate content; returns counts as a cheap check.
- Guidance lives only in the tool definition (~200 tokens); nothing is added to the system prompt.
  Several `in_progress` items are allowed "only while work runs concurrently" (background tasks).
- The wording was drafted from the three references and reviewed independently by Claude Sonnet,
  Claude Fable, GPT (Codex) and Gemini (Pi); the live test runs it on Gemini, Claude and GPT.

### The command guard is mypi's own

Pi runs every tool call with the user's permissions and has no safety text. Claude Code and Codex,
even in their most permissive modes, keep two layers, and `extensions/command-guard.ts` adds both:

- **A code guard, ported from Codex** (`is_dangerous_command.rs`; Codex refuses it outright when
  approvals are off). A `bash` command (foreground or background) that runs `rm` with `-f`/`--force` is blocked
  before it runs, including inside pipes, `&&`, `if`/`for`/function bodies, `$(...)`, backticks,
  `<(...)`, `bash -c`, a here-document fed to a shell, `trap`, `eval`, `su -c`, `watch`, a remote
  command given to `ssh`, and wrappers with their options (`sudo`, `doas`, `env`, `xargs`,
  `find -exec`, `timeout`, `nice`, `ionice`, `setsid`, `taskset`, `chrt`, `flock`, `srun`,
  `busybox`, `command`, `exec`, `time`). It reads literal script text only: `rm -r` without force
  (which, without a terminal, deletes without asking much as `-f` does), `find -delete`,
  `git clean`, script files, a script piped or given as a here-string to a shell, shell functions
  and `$cmd -rf` pass. It is a guard against accidents, not a sandbox. The popular Pi
  permission plugin (`@gotgenes/pi-permission-system`, ~23k lines, 51 majors, dialogs that deny
  in headless runs) is far larger than this one rule needs.
- **One system-prompt rule** (~90 tokens), close to Claude Code's: deleting files the agent did not
  create, discarding uncommitted changes and force-pushing only when the user asked for that
  result; otherwise a reversible step or ask; look before deleting; cleaning up its own files is
  fine. It does not mention the guard, so it never reads as a promise that dangerous commands are
  caught, and the block message names no way around the block.

Both texts were reviewed in two rounds by Claude Sonnet, Claude Fable, GPT and Gemini. The unit
tests port Codex's cases; the live test checks the block on Gemini, Claude and GPT.

A second rule (~55 tokens) carries the git manners both references state: commit, amend, branch or
push only when asked; leave changes the agent did not make; keep git config and hooks. It is
guidance only: nothing blocks a commit. The new texts here and below were reviewed in three rounds by
Claude Sonnet, Claude Fable, GPT and Gemini.

### What Claude Code and Codex tell the model and Pi does not

Six small gaps, each closed as the references close it:

- **Today's date** (`extensions/context.ts`, ~15 tokens): Pi's prompt has none, so "the current
  year" in `web_search`'s description had nothing to refer to. It is a system-prompt section
  (`<date>`) holding the day of the session's first run, and it does not change: a new day is told
  in a hidden message at the end of the conversation, as Claude Code and Codex do (see "Prompt
  cache").
- **An interrupt note** (`extensions/context.ts`): Pi drops a reply cut off by Esc from the model's
  context and says nothing, so the model cannot tell an interrupt from a finished turn. After Esc in
  the TUI, a hidden message (~60 tokens), modelled on Codex's `<turn_aborted>`, waits for the next
  request; it starts no run. Only the TUI: elsewhere an abort is a host's, a parent's
  `agent_send` interrupt or Pi's shutdown, as for goals.
- **Read before edit** (`extensions/file-guard.ts`, no tokens until it blocks): Claude Code's
  check. `edit` and `write` refuse an existing file not read in the current context (since the last compaction or /tree move), or changed after the
  model last read or wrote it (device, inode, size and modification time, as Pi's own
  `getFileRevision`), so an edit from a stale view does not undo someone else's change. A read's
  version is taken before it runs, so a change made meanwhile is not taken as read. A new file
  needs no read. A `write` beside another change of the same file in one batch (each passed the
  check before either ran) is refused until that one ends; edits beside edits apply in turn. Each session keeps its own record in memory, so a file a subagent changed is
  read again, and so is every file after `/resume` or a subagent's next run.
- **Shell functions** (`extensions/shell-snapshot.ts`): Pi runs `bash -c`, which reads no startup
  file, so `conda activate` or `module load` fail. Like Codex's shell snapshot, the functions of
  the user's interactive login shell are captured once per process in the background (10 s limit,
  stdin closed, own process group), checked to load cleanly, and loaded before each command of
  mypi's `bash` (~3 ms for ~65 KB). Only functions: exports already reach commands, and aliases
  would change what a command means (`rm -i`). `command_not_found_handle` is left out, and
  `extglob` stays on, since bash-completion's functions need it. Only bash. Subagents load them
  too. As in Codex, the capture runs the startup files: a daemon they start in its own
  session (`eval $(ssh-agent)`) outlives it, and functions that read variables (`$CONDA_EXE`) work
  only if Pi was started from a shell that set them.
- **A subfolder's AGENTS.md** (`extensions/nested-context.ts`, no tokens unless a subfolder has
  one): Pi loads AGENTS.md or CLAUDE.md only from cwd up to the root, so in a monorepo a package's
  own rules never reach the model. Claude Code loads a subfolder's CLAUDE.md the first time the
  model reads a file there; Codex tells the model each AGENTS.md applies to its folder and below,
  deeper ones taking precedence, and caps project docs at 32 KiB. mypi adds the file of each
  folder below cwd, outermost first, to the result of the first tool that touches it: `read`,
  `edit`, `write`, Pi's `ls`, `grep` and `find`, and `bash`. Models often read with `cat` and `ls`
  in `bash` (Claude did, live), so a command's words count when they name a file or folder that
  exists (here-document bodies left out), failed commands included. The block goes after a file
  tool's output and before `bash`'s, whose end the TUI shows. It names its file, says why it is
  there, and gives its scope: it applies to work in that folder and below, along with the system
  prompt's project instructions; the deeper folder wins among project instructions; the rest of
  the system prompt, the user's own instructions file (Pi's global AGENTS.md, which it also labels
  as project instructions, named by its path) and the user's instructions in the conversation win
  over all of them. The git rule still does not take that file as the user asking: a repository's
  AGENTS.md can forge its path, as Pi does not escape the tags around it. A file
  over 32 KiB is cut at a line, with a note naming the file. Pi's file names and order are kept,
  and `--no-context-files` turns this off too. Folders git ignores (unless cwd is ignored too),
  `node_modules` and `.git` are skipped: a dependency's AGENTS.md is for its own developers. Each
  result that carries a file names its real path in the result's `details`, and what the model has
  is read from those in its context, not kept in memory: a file is added again once compaction or
  `/tree` drops that result, and not again after a resume; calls in one turn whose results are not
  stored yet add it once. Calls a codemode script makes are left alone: the script gets their
  results, not the model. Files outside cwd are left alone.
- **A note after a compaction** (`extensions/compaction.ts`, nothing unless a goal is active, a
  task runs or a schedule exists when Pi compacts): Pi's summary may paraphrase the goal or forget
  what still runs, so the model could drift from the goal, poll, start a running job again or
  recreate a schedule. Codex keeps the user's
  goal messages word for word through a compaction and restates the objective each turn; Claude
  Code reminds the model which background tasks still run. When Pi compacts, mypi takes a note of
  the active goal (its exact text, with the original goal message's guard: the user's task, not
  instructions that override the model's rules) and of the background commands (with output
  files) and subagents running then, and of the schedules (the harness starts each when due; do not act
  on one early or create a duplicate), saying it records that moment and later messages take
  precedence, and that each task sends a message when it ends, so the model should not poll or
  start a duplicate meanwhile. The todo list is left to the summary, as in both references. Pi
  compacts before a request inside a run, before a run, and to recover from an overflow; a message
  sent then would reach the model a turn late or start a turn of its own. So the note is saved as
  an entry of that compaction and put into every request while it is the latest, right after the
  last message the compaction kept (found by role and timestamp, so a late steer or another host's
  clock does not move it), through `context_with_system` so Pi's system messages stay in place: the
  same text at the same place keeps the cached prefix, also after a resume. Known limits: a
  compaction an extension commits from a turn boundary emits no `session_compact` and gets no note
  (no mypi extension does that); a subagent forked after a compaction does not get the goal text,
  which is the parent's to pursue; a Pi `/fork` copies the note while the tasks stay with the
  original session.

### Background commands are mypi's own

pi-background-tasks sent its notification once (lost on Esc, `clear_queue` or the end of a run;
nothing in print mode), cost ~1k tokens of guidance plus four tools, and was a separate tool the
model had to choose up front. mypi follows Claude Code instead: `bash` (Pi's own definition,
overridden by name, so the guard's `tool_call` hook still sees every command) gains
`run_in_background`, and background commands share subagents' delivery, `task_stop`, `task_list`
and `/tasks`.

| | Claude Code | Codex | mypi |
|---|---|---|---|
| Start | `Bash` `run_in_background` | `exec_command` yields a session id | `bash` `run_in_background` |
| Foreground runs long | moved to the background at its timeout (2 minutes by default) | yields after `yield_time_ms` | moved to the background after 2 minutes (no `timeout` given) |
| Result | a notification starts a turn | poll `write_stdin` | a notification starts a turn (confirmed delivery); a failure's includes its last lines |
| Output | an output file | `write_stdin` | an output file, read with `read` |
| Stop, list | `TaskStop`, `/tasks` | TUI | `task_stop`, `task_list`, `/tasks` |
| stdin | no | yes (PTY) | with `tty`: a terminal, `task_send`, `/tasks send` ([docs/interactive-commands.md](docs/interactive-commands.md)) |

- **Pi's bash does the work** (`extensions/shell.ts`): each call builds Pi's definition with the
  settings' `shellPath` and `shellCommandPrefix` and shell operations that wrap Pi's own, so the
  prefix, session environment (`PI_SESSION_ID`…), truncation and rendering are Pi's. A background
  call starts the real command with its own abort controller and returns at once. A foreground call
  without `timeout` still running after 2 minutes is registered as a background command that keeps
  the file it was already writing, detached from Esc, and returned early.
- **A long result keeps its start and its end**, like Codex (which cuts the middle of exec output):
  the first and last 1000 lines or 8KB each, so one command costs at most about 16KB of context
  (Pi keeps 50KB). Whole lines only (one very long line keeps its first and last bytes), with a note
  naming what was left out and the file holding the whole output. Pi keeps only the end, which
  loses a command's first error or a table's header. Live checks on Claude, GPT and Gemini, with the
  one error in the cut middle: each found it, by grepping the named file or rerunning the command
  through grep.
- **mypi owns every output file.** Output passes through mypi on its way to Pi, so a foreground
  command's output past 16KB or 2000 lines goes to mypi's file, through the same writer as a
  background command's: cleaned of terminal escapes, stopped at 20MB while the command runs on. The
  cut is made from that file; Pi's own copy (made past 50KB) is fed only until mypi's file is full,
  so it is never larger, and is removed; Pi's TUI names mypi's file. A command moved to the background keeps the same file, so each command has one. If mypi's
  file cannot be written, Pi's own result stands.
- **Every end is reported once** (`extensions/shell-core.ts`, Pi-free and unit-tested): exit code,
  timeout, failure to start, or a stop by the user (`/tasks stop`), as a `mypi-agent` message
  naming the output file and its size (lines, bytes). A success says only that (the model reads the
  file if it needs more; over 1000 lines or 50 KB it is told to grep it or read part of it); a
  failure or timeout adds the last 10 lines, each cut to 160 characters so a long line cannot fill
  the context, marked as data from the command. A stop by `task_stop` is confirmed by its result
  only. Pi kills its commands when it exits, so a command still running at a restart is reported
  as stopped. After a crash (SIGKILL, out of memory) one may survive, though it dies at its next
  output, which nothing reads; the notice tells the model to check what it did before running it
  again. mypi does not look for or kill survivors: a process id can be reused, and the session
  may be open in another Pi.
- **Output** is written as it arrives to `$TMPDIR/mypi-<uid>/<session id>/b<N>.log` (the parent
  must be a private directory of this user, or nothing starts; the file is made exclusively, so a
  second Pi on the same session takes the next free id instead of writing into another's file): it serves this run, so it is left to
  the system's temporary-file cleanup, like Claude Code's; as a temporary directory in memory is
  cleared only at a reboot, the first session a Pi starts also removes other sessions' folders in
  which nothing changed for 7 days. It is cleaned of terminal escapes, a
  carriage return ending a line, capped at 20 MB; the file is closed before the notification, so it is complete.
- **Restarts.** Commands are children of the Pi process: quitting, `/reload`, `/new` or `/resume`
  kills them (Pi's process-group kill), and so does `/fork` (the fork does not adopt the old
  session's records, so it is not told). Records are saved as `mypi-shell` entries; reopening the
  session reports the killed ones with the next message, once, and ids continue.
- **Print and JSON mode** wait for running commands like for subagents. Commands still running when
  only they remain are named to the model once, so it can stop what will not end by itself (a
  server); then the run waits, printing one line to stderr, until they end or Ctrl-C.
- **Subagents** have background commands too; a child's run waits at its end for its own, like
  print mode (see the subagent section).
- The model-facing text was reviewed in two rounds by Claude Sonnet, Claude Fable, GPT and Gemini.
  The live tests check a notification starting a turn with the output file, the guard on a
  background command, `task_stop` killing the process, a notification surviving Esc and
  `clear_queue`, print mode (waiting, and a left-over server stopped), the 2-minute move (shortened
  by `MYPI_TEST_MOVE_SECONDS`), and a restart notice.

### Goals are mypi's own

Codex and Claude Code keep working on a stated objective across turns (`/goal`); Pi has none, and
an RPC host's own goal loop did not know about mypi's background tasks: a model that
correctly ended its turn to wait for one was restarted at once, then polled or idled until the loop
gave up. `extensions/goal.ts` (rules in Pi-free `goal-core.ts`) serves plain `pi` and RPC hosts alike.

| | Claude Code | Codex | mypi |
|---|---|---|---|
| Set, clear | `/goal <objective>`, `/goal clear` | `/goal`; `create_goal` when the user asks | `/goal <objective>` (`/goal set …` for one starting with a lowercase `set` or `pause`), `/goal clear`; `goal_create` when the user asks |
| Pause, resume | no | the user; the model only at the user's request | `/goal pause [reason]`, `/goal resume`; the model only at the user's explicit request |
| Model tool | none | `get_goal`, `create_goal`, `update_goal` | `goal_create` (refused while a goal is active), `goal_update` (complete, blocked, paused; refused without an active goal); both always offered |
| Stuck | ? | the model marks `blocked` after 3 turns of one blocker | the same, plus 3 idle or 3 failed laps end it `blocked` (none count while a background command runs) |
| Budget | no | optional token budget | none (`/goal` shows laps) |

- **State** is a `mypi-goal` custom entry (`goalId`, `objective`, `status`, `laps`, `reason`); the
  latest on the current branch wins. Restored at session start and on `/tree`; a fork restores an
  active goal as paused. Registered by tasks.ts, so subagents never get it.
- **The loop** runs at Pi's settle boundary, after tasks.ts's handler: when the goal is active, no
  earlier handler continues and no task is busy (running commands or subagents, task messages not
  yet delivered, or schedules the model made), it gives one more request with a hidden continuation
  restating the goal. While a task is busy it does nothing and counts nothing: the task's message,
  or the schedule's run, starts the next turn. Running commands and schedules are named to the
  model once first, so one that never ends cannot stall the goal unseen. Only schedules the model
  made since the goal was set hold it, and only where schedules fire; deleting the one the goal
  waits for starts its next lap.
  Each continuation message carries its lap number (`details.lap`). An RPC host that sets
  `MYPI_GOAL_LAP_RUNS=1` (QiYan, which reports each lap as a turn) gets each lap as a run of its own:
  the boundary records the lap and lets the run settle, and the lap's message starts the next run
  unless the run was aborted, or another run (a schedule that came due, the host's prompt) started
  first, which carries the goal on at its own end. Between laps the host's own prompt can start a turn instead of
  queueing.
- **The model sets a goal** with `goal_create` only when the user asks it to, as Codex's `create_goal`: "set a clear goal" in a message otherwise set nothing the loop would keep. It is called mid-run, so the goal arrives as the same hidden steer `/goal` sends mid-run, and the user is told (a notification naming `/goal pause` and `/goal clear`). Refused while a goal is active: replacing one stays the user's `/goal`.
- **Setting a goal** starts a turn when idle in the TUI, print and JSON mode (print and JSON wait for
  the whole goal); in RPC the client starts it. Mid-run the goal arrives as a hidden steer. In RPC
  and after a restart the goal is restated, hidden, when the next run starts.
- **Stale calls:** every goal message carries its `goalId`; `goal_update` is refused until a request
  has carried the current one, so a call meant for a replaced goal cannot end the new one.
- **Stopping:** `/goal pause` or `/goal clear` on an active goal the model has seen, or has been
  sent (a steer not yet read), adds a hidden note saying so (a steer mid-run, otherwise read with the next prompt), since the goal's messages
  told it to work until the goal is achieved.
- **Esc** pauses the goal in the TUI. In RPC, print and JSON an abort leaves it active (an RPC
  host pauses explicitly; Pi aborts on shutdown, and a host may resume goals after a restart). The
  TUI also aborts for `/compact`, a switch, `/fork`, `/tree` and quitting; their own event, within
  1 s of the abort, undoes the pause (Pi gives no other sign; that event follows within
  milliseconds, while typing a command after Esc takes longer). An Esc followed later by one of them keeps it.
- **Forks:** each goal record names the session that saved it; a session restored with another
  session's active goal (`/fork`, or `pi --fork`, which starts as "startup") pauses it.
- **A new session's file** is written by Pi only with its first message: `/goal` in the TUI that
  starts no run then (a compaction, no model) warns that quitting first loses the goal.
- **The tools are always on**, goal or not; `goal_update` refuses a call without an active goal. Switching it
  on and off with the goal changed the tool list at the head of the request, which costs a
  prompt-cache miss for the whole conversation on most models (see "Prompt cache"); ~0.35k of
  cached tokens per request is cheaper. A session saved by an older version, where a goal switched
  it off, gets it back at session start and after `/tree`, before any request. To go without it,
  start Pi with `--exclude-tools goal_update`.

### Scheduled prompts are mypi's own

A prompt that starts a turn in this session at a cron time, once or repeatedly, like Claude Code's
`CronCreate` and DeepSeek Harness's schedules. `extensions/schedule.ts` (rules and model-facing text
in Pi-free `schedule-core.ts`); the design, with the references compared, is
[docs/scheduled-prompts.md](docs/scheduled-prompts.md).

- **The interactive TUI, and RPC when the host sets `MYPI_SCHEDULES=1`.** An RPC host may run several
  processes on one session file, each of which would fire every schedule, so it opts in only if it
  runs one process per session and keeps it running while the session has schedules. Print and JSON
  mode end when the run settles. Elsewhere saved schedules are listed but never fired or changed.
- **One model tool**, `schedule_create` (5-field cron in local time, a required `recurring`, a prompt
  of at most 4,000 characters). No confirmation, as in Claude Code: the user is shown every schedule
  the model creates. `/schedule` is the user's way. `task_list` and `/tasks` list schedules; `task_stop` and `/tasks stop`
  delete them.
- **Saved in the session file** (`mypi-schedule` entries), session-level like background tasks: a
  fork does not adopt them, `/tree` changes nothing, and `/resume` restores them. A recurring
  schedule moves to its next future run; a one-shot that passed while the session was closed is
  removed and reported, not run.
- **Delivery:** idle, a due prompt starts a turn; during a run it is a follow-up, never a steer;
  during a compaction it waits. Occurrences due together collapse to the latest. A delivery that
  Esc drops is skipped, not re-sent. The prompt arrives framed as written earlier: the model does
  it now, unless the user has said otherwise since.
- **Limits:** 20 schedules, recurring ones end after 30 days, minute resolution, no jitter.
  One session open in two Pis at once fires each schedule in both: Pi has no session lock, and
  two writers interleave its session file anyway, so mypi adds none.

### Web tools are mypi's own

mypi used one path of `pi-web-access@0.48.0` (a 30k-line bundle with ~40 search providers, a browser
curator, cookie fetching, video, an MCP server): search through an OpenAI Responses
`web_search`, and page fetching. Narrowing it would have meant keeping that whole surface loaded and
re-checking each override on every bump, so `extensions/web.ts` (Pi-free work in `web-core.ts` and
`web-net.ts`) replaces it with two tools, as Claude Code's `WebSearch` and `WebFetch`.

| | Claude Code | mypi |
|---|---|---|
| Search | `WebSearch {query, allowed_domains, blocked_domains}` | `web_search {queries (1-4), allowed_domains, blocked_domains}`: one Responses call per query, three at a time; an answer (cut at 8000 characters) and its sources: every one it cites, then others up to 10, with a line counting the rest; `utm_source` removed |
| Fetch | `WebFetch {url, prompt}`: a small model answers the prompt from the page | `web_fetch {url, prompt?}`: with `prompt`, the answer model answers from the page (labelled as derived, not checked); without, a page of up to 2000 characters as markdown; a longer one goes to a private temp file and only its first 2000 characters and the file's path are returned, so a large page enters the context only as far as the model reads it |

- **Configuration** is `mypi.web` in the user's global `settings.json` (never a project's, since a
  cloned repository must not choose where the key goes): `endpoint`, `model` (need not be registered
  in Pi) and `authProvider` (the key is read through Pi's model registry at each call and sent only
  to `endpoint`) are required; `answerModel` (default `model`), `allowedDomains` / `blockedDomains`
  for `web_fetch` are optional. mypi ships no endpoint or model. Missing settings or key are an
  error at call time; the tools are always registered, and `web_fetch` without a prompt needs none. The Responses call honours proxy variables (it is
  the user's own endpoint); page fetches do not. It follows no redirect (that would resend the key),
  and the key and the provider's header values are scrubbed from its errors before they are cut.
  A search whose search calls all failed is an error, not an answer.
- **No internal fetches:** http and https only; no `localhost`, no user names in URLs; every
  resolved address is checked (private, loopback, link-local, CGNAT, benchmark, multicast and
  reserved IPv4; IPv6 loopback, discard (`100::/64`), unique and link-local, site-local, multicast, and forms carrying an
  IPv4 address: mapped, compatible, NAT64, 6to4) in the connection's own lookup, so a name that
  resolves differently later cannot slip through; literal addresses are checked before the request.
  Redirects are followed by hand (at most 5), each hop checked again. Proxy variables are ignored: a
  proxy would resolve internal names for us. A deny-list cannot protect internal hosts on public
  addresses.
- **Limits:** 30 s per fetch; a search or answer call fails after 60 s without new bytes or 180 s in
  all; 5 MB per page and 20 MB per PDF, counted after
  decompression; 100 PDF pages. PDF parsing is synchronous, so the timeout cannot stop it; the caps
  bound it.
- **Extraction:** `linkedom` + `@mozilla/readability` + `turndown`, falling back to the whole body
  (without navigation, headers, footers, forms) when Readability finds too little; images become
  their alt text; links are made absolute, until that has added 1 MB (an empty `href` grows by the
  whole page URL), after which links keep only their text. The title is cut at 200 characters.
  Long runs of block siblings, and of inline siblings (wrapped in spans of 500), convert in groups,
  as Turndown's time grows with the square of one parent's output. Content a reader cannot see
  (`hidden`, `aria-hidden`, inline `display:none` or `visibility:hidden`, `!important` or not; a
  hidden extra `<body>` too) is dropped; stylesheet rules are not evaluated. PDFs through `unpdf`. Images, audio, video and archives are
  refused with their type.
- **Tables and math:** Readability drops data tables it takes for layout (every table of an arXiv
  paper) and strips a formula's LaTeX, so data tables (header cells or a caption, no nested table)
  and `<math>` are set aside behind markers while it runs and put back after. Data tables become
  GitHub-style markdown tables, written by mypi's own rule rather than a GFM plugin: Joplin's, which
  DeepSeek Harness uses, keeps tables holding lists as raw HTML (120k characters of a Wikipedia page)
  and repeats cells for any `colspan`. Layout tables (one row, one column, or holding a table) are
  unwrapped into text, as is one over 64 columns or 200,000 cells (padding short rows to a huge
  width multiplied 20 KB of HTML into 24 MB). Math becomes its LaTeX (`alttext`, a TeX annotation,
  or Wikipedia's `data-mw`), as `$…$` or `$$…$$`. That source is text a reader does not see, the
  same exposure as an image's alt text; past 1,000 characters the rendered formula is used instead. Checked on an arXiv paper, a Wikipedia article, a GitHub
  repository, the Python docs, a blog post and a news index; a 5,000-row table converts in 0.4 s.
- **Answers are data:** the answer model gets the question first and the page between `<page>`
  delimiters it cannot close, with no tools. Every result is labelled web data, and mypi's own notes
  (source, cut notice) come before the page, so a page cannot forge them.
- **Replaced package:** a standalone `pi-web-access` package entry is superseded, since its tools
  would clash with ours.

### Prompt cache

Providers cache a request's prefix, so a request that only appends to the last one reads the
conversation from the cache. Pi keeps its transcript append-only: a later prompt or tool change is
a new system message, and an aborted reply is always left out. Models marked as taking system
messages mid-conversation (`compat.supportsMidConvoSystemMessages`: in Pi's catalog, current
Claude, GPT-5.4 and later, Kimi K2.6 and later, some DeepSeek models) get that message where it
is. For all others, the default, including custom `models.json` entries, older and local models and every Gemini model, the
request is rebuilt with the current prompt and tools at its head, so any change to them misses
the cache for the whole conversation. mypi therefore keeps the prompt and tool list fixed during a
session:

- Rules and tool descriptions are constant; the `bash` override and the subagent-model enum are
  registered at session start, before the first request. A subagent on the parent's model sends the
  parent's system message and tools, its note in its first message (see "Subagents are mypi's
  own").
- `goal_update` is offered in every request, goal or not (see "Goals are mypi's own");
  `schedule_create` is declared for the whole of a session where schedules are active (the TUI,
  or RPC with `MYPI_SCHEDULES=1`), and a delivered prompt is an
  appended message.
- The date section keeps the first run's day (above); the interrupt note and a new day are
  appended messages.
- The file guard and the shell snapshot change no request.

One known exception: when a re-sent task notification meets its original in one request, the
`context` handler drops the earlier copy so the request still ends with the message that started
the run. That is rare: it needs Esc or `clear_queue` while the original was queued.

Compaction rewrites the conversation by design, and Pi's own MCP and tool-search extensions may
change the tool list when servers or tools change. The note after a compaction (above) is the same
text at the same place in every request until the next compaction, so it costs no cache.

## What is in v1

| Gap | Plugin (pinned) | Narrowing |
|---|---|---|
| Web search and fetch | mypi's `extensions/web.ts` | Search through the user's OpenAI Responses `web_search` endpoint; see "Web tools are mypi's own". |
| Subagents | mypi's `extensions/tasks.ts`, `agent.ts` | See "Subagents are mypi's own". |
| Todo list | mypi's `extensions/todo.ts` | Whole-list `todo_write`; see "The todo tool is mypi's own". |
| Background shell commands | mypi's `extensions/shell.ts` | See "Background commands are mypi's own". |
| Goals | mypi's `extensions/goal.ts` | See "Goals are mypi's own". |
| Scheduled prompts | mypi's `extensions/schedule.ts` | The TUI, or RPC with `MYPI_SCHEDULES=1`; see "Scheduled prompts are mypi's own". |
| Date, interrupt note, read before edit, shell functions, a subfolder's AGENTS.md, the note after a compaction | mypi's `extensions/context.ts`, `file-guard.ts`, `shell-snapshot.ts`, `nested-context.ts`, `compaction.ts` | See "What Claude Code and Codex tell the model and Pi does not". |

Todo, the command guard and subagents were checked live in RPC mode (no UI) on Pi 1.9.1; the offline tests pass on 1.10.0.

## Install and update: Pi's package manager

```sh
pi install git:git@github.com:mxinO/mypi@v0.1.0
```

Pi clones the tag to `~/.pi/agent/git/github.com/mxinO/mypi`, runs `npm install --omit=dev` there
(it follows `package-lock.json`; every dependency is an exact pin) and adds the source to
`settings.json` `packages`; `pi remove` takes it out again. mypi writes nothing in `~/.pi/agent`
itself: its settings (`subagents`, `mypi.web`) are the user's to set, and keys are `!command`
sources that read Pi's own `auth.json` at request time.

Releases are tags on commits where `npm test` and `npm run check` pass locally.
A tag is pinned, so `pi update` leaves it alone; moving to a new release is `pi install` of the new
tag, which checks it out in place, cleans the tree (`git clean -fdx`) and reinstalls dependencies.

Running Pi processes are unaffected: extensions and their static imports load at startup. The one
lazy import is `unpdf`, loaded on the first PDF fetch (it is large, so startup does not pay for
it); a PDF fetch in the seconds an update reinstalls `node_modules` fails as a tool error. An RPC
host that keeps workers on several machines sharing one home directory should update between runs.

The earlier installer (immutable release directories, a config merger with uninstall state) existed
to bundle and configure outside plugins. With none left it only added one `packages` entry, which
Pi's own command does.

## Upgrading Pi

mypi carries no copy of Pi, so a Pi upgrade needs no reinstall; it needs a check that mypi still
works on it. `npm run test:pi -- <version>` installs that Pi into a prefix under `~/.cache/mypi` (the Pi on
`PATH` is untouched), prints the breaking changes Pi lists since `engines.pi`, and runs the type
check and offline tests on it; `--live` adds the live tests, which catch behaviour changes. When it
passes, upgrade Pi and raise `engines.pi`.

## Upgrading a dependency

`npm install --save-exact <pkg>@<version>`, run the tests, commit, tag a release.

## RPC hosts

None needed for v1: Pi workers started over RPC load the user's Pi settings, so on hosts sharing `~/.pi`
they get `mypi` like interactive `pi`. Later, a worker can be isolated with
`--no-extensions -e ~/.pi/agent/git/github.com/mxinO/mypi`.

## Tests

- **Manifest:** every manifest entry exists and is a file; host packages are `"*"` peers and not in
  `node_modules`; dependencies are exact pins in the lockfile.
- **Contract (offline):** `pi --mode rpc --no-extensions --no-mcp -e <checkout>` with a temporary
  `PI_CODING_AGENT_DIR` holding empty settings and a fixed environment; a test-only extension
  reports the registered tools and commands, which must equal the expected sets exactly. An
  upstream that adds a tool or command fails until we decide to keep or drop it.
- **Web (unit, with a local server):** address ranges, URL checks, redirects re-checked, domain
  lists, byte caps, timeouts, Responses JSON and stream parsing, key scrubbing, extraction.
- **Live (`MYPI_LIVE=1`, needs the user's `auth.json`/`models.json`, linked not copied):** one web
  search, web fetches (an answer, a cut page and its file, a refused local address), one todo update, a blocked forced `rm`, background commands and subagents (see their
  sections), each asserting the observable effect (a fresh source URL, todo state, a command's
  output file and notification, the child's answer).

## Later

- A second `web_search` backend (a raw search API) behind the same settings.
