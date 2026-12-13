# mypi: a full-featured Pi harness from popular community plugins

## Goal

Pi ships four tools (`read`, `bash`, `edit`, `write`) and MCP. Codex and Claude Code also give the
model web search and fetch, subagents, a todo list and background shell tasks. `mypi` fills those
gaps by **collecting existing popular Pi plugins and MCP servers** and narrowing each one down to
what we need. Where no plugin matches what Claude Code and Codex do, and matching it would take a
fork or a large patch, mypi writes a small tool of its own instead (todo list, command guard,
subagents, background commands).

Requirements:

1. **One command installs everything**, plugins and their configuration, on a fresh machine.
2. **Upstream updates stay mergeable.** Taking a new upstream version must be a version bump plus,
   at worst, re-applying a small patch, never a hand-merge of a fork.
3. The same install serves interactive `pi` and Pi workers driven over RPC (`pi --mode rpc`).
4. No secrets in the repo.

Non-goals: replacing a plugin that config or a small patch can fix; publishing to npm; supporting Pi versions other than the
one pinned in `package.json` `engines`.

## How it is built: one Pi package that bundles other Pi packages

`mypi` is an ordinary local Pi package. Pi's package docs allow a package to depend on other Pi
packages and list their resources by `node_modules` path. `package.json`:

- `dependencies` pins every upstream plugin to an **exact** version (no `^`).
- The `pi` manifest lists **only the resources we keep**. Anything not listed (an upstream's
  prompts, skills, or an extension file we do not want) never loads.
- Host packages (`@earendil-works/pi-*`, `typebox`) stay out of `dependencies`, as Pi requires.

Pi installs nothing for a local package, so the install script runs `npm ci` itself. Manifest
entries name exact files, never directories (a directory without an index loads every `.js` in
it), and Pi silently skips a missing path, so a test checks every entry. `.npmrc` sets
`legacy-peer-deps=true`: plugins declare Pi itself as a peer, and npm would otherwise install a
second copy of Pi into `node_modules`. `allow-git=root` permits the one git dependency.

## Three ways to narrow a plugin, in order of preference

1. **Configuration** the plugin already supports (its own config file, Pi settings keys). Upstream
   updates cannot conflict with it; at worst a key is renamed, which the contract test catches.
2. **Resource selection** in the `pi` manifest: keep some extension files, prompts or skills and
   drop the rest. Also conflict-free.
3. **A patch**, only when 1 and 2 cannot do it. Patches live in `patches/` as
   [patch-package](https://github.com/ds300/patch-package) files keyed by package and version, and
   are applied by an explicit `install.sh` step that fails on any patch that no longer applies. Each patch is small, does one thing, and starts with a comment
   linking the upstream issue or PR that would make it unnecessary. When upstream merges the fix,
   the patch is deleted.

A failed patch is redone against the new version with patch-package's normal workflow (edit in
`node_modules`, `npx patch-package <pkg>`).

## Context budget

Every tool declaration and prompt guideline is sent on every request, so each plugin is held to
what Claude Code and Codex give their models for the same job. Anything beyond that is switched
off or rewritten through configuration; what has no switch is accepted rather than patched.

Measured on the first request of a session (characters / 4):

| | System prompt | Tools | Total |
|---|---|---|---|
| Pi alone | ~600 | ~700 | ~1.3k |
| mypi v0, plugins as shipped (incl. pi-subagents, pi-background-tasks) | ~2.1k | ~5.0k | ~7.1k |
| mypi | ~0.8k | ~2.8k | ~3.6k |

Trimmed against Claude Code and Codex: `source_check` (neither has it), the todo plugin and the
subagent plugin (replaced by mypi's own `todo_write` and `agent`, see below), and
pi-background-tasks (~1k of guidance and four tools, replaced by `bash`'s `run_in_background`), and
pi-web-access's three tools (~0.6k, replaced by mypi's `web_search` and `web_fetch`, ~0.25k).
The four subagent and task tools cost ~1.1k; the `bash` addition ~0.2k.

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
| Stop | `TaskStop` | `close_agent` | `task_stop` (shared with background commands); the user: `/tasks stop <id>` |
| List | `/tasks` | `list_agents` | `task_list` (status, latest activity, session file); `/tasks` |
| Isolation | `isolation: "worktree"` | cloud | `isolation: "worktree"` |
| Depth, concurrency | 1 | limits | 1; 4 running, the rest queued |
| Named agent types | `.claude/agents` | roles | not included: Pi has no agent-definition format; a role is a prompt |

- **The child** is an in-process session built the way Pi's CLI builds one
  (`createAgentSessionServices` + `createAgentSessionRuntime`): the user's settings and packages,
  the parent's CLI resource flags (`-e`, `--no-extensions`, `--no-mcp`, skills, system-prompt
  flags; read with Pi's own `parseArgs`), Pi's built-in MCP / codemode / tool_search extensions,
  the parent's project trust, model and thinking level, and the parent's active tools (so `--tools`
  carries over) minus the four task tools (`agent`, `agent_send`, `task_stop`, `task_list`;
  `excludeTools`, a hard registry filter: children cannot start children). It starts ~60 ms after the call and costs the parent a few MB; a separate `pi`
  costs ~150 MB and ~0.5 s. The runtime is disposed after every run, which runs `session_shutdown`,
  so the child's MCP servers and timers stop. A child keeps Pi's plain foreground `bash` (no
  `run_in_background`, no move): its final answer ends it, and it is told so. Tasks and
  messages are sent as text: a leading `/` is not a command.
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
  run. A queued child takes its messages with its task.
- **Confirmed delivery.** A notification is pending until its message appears in the parent's
  transcript (`message_end`). After each parent run it is sent again: Esc and RPC's `clear_queue`
  drop queued messages, and one sent as a run ends can miss it. After Esc it is added without
  starting a run, so the interrupt holds. A `context` handler drops a duplicate when the original
  survives too. Print and JSON mode end when the run settles, so an `agent_before_settle` handler
  holds the run until the children report and hands the reports to the model; SIGINT, SIGTERM and
  SIGHUP stop the children during that wait.
- **Saved sessions.** A child's session is saved in `<parent session dir>/<parent id>.agents/`
  (Pi lists sessions one level deep, so they stay out of `/resume`), with the parent as
  `parentSession`; a parent without a session file keeps them in memory. The registry is saved as
  `mypi-agent` entries in the parent session and rebuilt from the entries this session owns (a
  `/fork`ed session does not adopt them). `/reload`, `/new`, `/resume`, `/fork` and quitting stop
  running children; reopening the session reports them with the next message, once.
- **Fork** seeds the child with the parent's context up to, not including, the message holding the
  call, without subagent notifications; the model and thinking level are the parent's (a history
  may not replay on another model family).
- **Worktree** isolation adds `git worktree add -b mypi/agent-<session>-<id>` from HEAD under
  `<git common dir>/mypi-worktrees/`; the child works there and is told the path it replaces.
  After each run a worktree whose HEAD is unchanged and whose status is empty is removed with its
  branch; otherwise it is kept and named in the notification.
  Worktree commands run one at a time and retry on git lock errors.
- **Usage**: each run's model usage is added to the parent's (`pi.appendUsage`, kind `subagent`).
- Not included: named agent types, nested subagents. A child has no UI, so `pi-google-workspace`
  refuses its confirm-gated writes; a parent started with `--api-key` or on a llama.cpp model cannot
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
  `<(...)`, `bash -c`, a here-document fed to a shell, `trap`, and wrappers with their options
  (`sudo`, `doas`, `env`, `xargs`, `find -exec`, `timeout`, `nice`, `command`, `exec`, `time`). It
  reads literal script text only: `rm -r` without force, `find -delete`, `git clean`, script files,
  a script piped into a shell, `eval` and `$cmd -rf` pass. It is a guard against accidents, not a
  sandbox. The popular Pi
  permission plugin (`@gotgenes/pi-permission-system`, ~23k lines, 51 majors, dialogs that deny
  in headless runs) is far larger than this one rule needs.
- **One system-prompt rule** (~90 tokens), close to Claude Code's: deleting files the agent did not
  create, discarding uncommitted changes and force-pushing only when the user asked for that
  result; otherwise a reversible step or ask; look before deleting; cleaning up its own files is
  fine. It does not mention the guard, so it never reads as a promise that dangerous commands are
  caught, and the block message names no way around the block.

Both texts were reviewed in two rounds by Claude Sonnet, Claude Fable, GPT and Gemini. The unit
tests port Codex's cases; the live test checks the block on Gemini, Claude and GPT.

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
| Foreground runs long | moved to the background | yields after `yield_time_ms` | moved to the background after 10 minutes (no `timeout` given) |
| Result | a notification starts a turn | poll `write_stdin` | a notification starts a turn (confirmed delivery); a failure's includes its last lines |
| Output | an output file | `write_stdin` | an output file, read with `read` |
| Stop, list | `TaskStop`, `/tasks` | TUI | `task_stop`, `task_list`, `/tasks` |
| stdin | no | yes (PTY) | no |

- **Pi's bash does the work** (`extensions/shell.ts`): each call builds Pi's definition with the
  settings' `shellPath` and `shellCommandPrefix` and shell operations that wrap Pi's own, so the
  prefix, session environment (`PI_SESSION_ID`…), truncation and rendering are Pi's. A background
  call starts the real command with its own abort controller and returns at once. A foreground call
  without `timeout` still running after 10 minutes is registered as a background command (its
  output so far, up to 1 MB, is written first), detached from Esc, and returned early.
- **Every end is reported once** (`extensions/shell-core.ts`, Pi-free and unit-tested): exit code,
  timeout, failure to start, or a stop by the user (`/tasks stop`), as a `mypi-agent` message
  naming the output file. A success says only that (the model reads the file if it needs more); a
  failure or timeout adds the last 10 lines, each cut to 160 characters so a long line cannot fill
  the context, marked as data from the command. A stop by `task_stop` is confirmed by its result
  only.
- **Output** is written as it arrives to `$TMPDIR/mypi-<uid>/<session id>/b<N>.log` (the parent
  must be a private directory of this user, or nothing starts): it serves this run, so it is left to
  the system's temporary-file cleanup, like Claude Code's. It is cleaned of terminal escapes, a
  carriage return ending a line, capped at 20 MB; the file is closed before the notification, so it is complete.
- **Restarts.** Commands are children of the Pi process: quitting, `/reload`, `/new` or `/resume`
  kills them (Pi's process-group kill). Records are saved as `mypi-shell` entries; reopening the
  session reports the killed ones with the next message, once, and ids continue.
- **Print and JSON mode** wait for running commands like for subagents. Commands still running when
  only they remain are named to the model once, so it can stop what will not end by itself (a
  server); then the run waits, printing one line to stderr, until they end or Ctrl-C.
- **Subagents** have no background commands: a child's final answer ends it, so a command left
  running would either hang it or die unreported.
- The model-facing text was reviewed in two rounds by Claude Sonnet, Claude Fable, GPT and Gemini.
  The live tests check a notification starting a turn with the output file, the guard on a
  background command, `task_stop` killing the process, a notification surviving Esc and
  `clear_queue`, print mode (waiting, and a left-over server stopped), the 10-minute move (shortened
  by `MYPI_TEST_MOVE_SECONDS`), and a restart notice.

### Goals are mypi's own

Codex and Claude Code keep working on a stated objective across turns (`/goal`); Pi has none, and
an RPC host's own goal loop did not know about mypi's background tasks: a model that
correctly ended its turn to wait for one was restarted at once, then polled or idled until the loop
gave up. `extensions/goal.ts` (rules in Pi-free `goal-core.ts`) serves plain `pi` and RPC hosts alike.

| | Claude Code | Codex | mypi |
|---|---|---|---|
| Set, clear | `/goal <objective>`, `/goal clear` | `/goal`; `create_goal` when the user asks | `/goal <objective>` (`/goal set …` for one starting with a verb), `/goal clear` |
| Pause, resume | no | the user; the model only at the user's request | `/goal pause [reason]`, `/goal resume`; the model only at the user's explicit request |
| Model tool | none | `get_goal`, `create_goal`, `update_goal` | `update_goal` (complete, blocked, paused), active only while a goal runs |
| Stuck | ? | the model marks `blocked` after 3 turns of one blocker | the same, plus 3 idle or 3 failed laps end it `blocked` |
| Budget | no | optional token budget | none (`/goal` shows laps) |

- **State** is a `mypi-goal` custom entry (`goalId`, `objective`, `status`, `laps`, `reason`); the
  latest on the current branch wins. Restored at session start and on `/tree`; a fork restores an
  active goal as paused. Registered by tasks.ts, so subagents never get it.
- **The loop** runs at Pi's settle boundary, after tasks.ts's handler: when the goal is active, no
  earlier handler continues and no task is busy (running commands or subagents, or task messages not
  yet delivered), it gives one more request with a hidden continuation restating the goal. While a
  task is busy it does nothing and counts nothing: the task's message starts the next turn.
- **Setting a goal** starts a turn when idle in the TUI, print and JSON mode (print and JSON wait for
  the whole goal); in RPC the client starts it. Mid-run the goal arrives as a hidden steer. In RPC
  and after a restart the goal is restated, hidden, when the next run starts.
- **Stale calls:** every goal message carries its `goalId`; `update_goal` is refused until a request
  has carried the current one, so a call meant for a replaced goal cannot end the new one.
- **Esc** pauses the goal in the TUI. In RPC, print and JSON an abort leaves it active (an RPC
  host pauses explicitly; Pi aborts on shutdown, and a host may resume goals after a restart).
- **Tool activation** switches only when a goal starts or ends, never on pause and resume: a change
  of tools costs one prompt-cache miss on most providers.

### Web tools are mypi's own

mypi used one path of `pi-web-access@0.48.0` (a 30k-line bundle with ~40 search providers, a browser
curator, cookie fetching, video, an MCP server): search through the hub's OpenAI Responses
`web_search`, and page fetching. Narrowing it would have meant keeping that whole surface loaded and
re-checking each override on every bump, so `extensions/web.ts` (Pi-free work in `web-core.ts` and
`web-net.ts`) replaces it with two tools, as Claude Code's `WebSearch` and `WebFetch`.

| | Claude Code | mypi |
|---|---|---|
| Search | `WebSearch {query, allowed_domains, blocked_domains}` | `web_search {queries (1-4), allowed_domains, blocked_domains}`: one hub Responses call per query, three at a time; an answer (cut at 8000 characters) and every source, cited first, `utm_source` removed |
| Fetch | `WebFetch {url, prompt}`: a small model answers the prompt from the page | `web_fetch {url, prompt?}`: with `prompt`, the answer model answers from the page (labelled as derived, not checked); without, the page as markdown, cut at 20000 characters with the whole text in a private temp file |

- **Configuration** is `mypi.web` in the user's global `settings.json` (all optional; never a
  project's, since a cloned repository must not choose where the key goes): `endpoint` (default the hub),
  `model` (a hub model id, need not be registered in Pi), `answerModel` (default `model`),
  `authProvider` (default `hub`; the key is read through Pi's model registry at each call and
  sent only to `endpoint`), `allowedDomains` / `blockedDomains` for `web_fetch`. A missing key is an
  error at call time; the tools are always registered. The hub call honours proxy variables (it is
  the user's own endpoint); page fetches do not.
- **No internal fetches:** http and https only; no `localhost`, no user names in URLs; every
  resolved address is checked (private, loopback, link-local, CGNAT, benchmark, multicast and
  reserved IPv4; IPv6 loopback, unique and link-local, site-local, multicast, and forms carrying an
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
  their alt text; links are made absolute. PDFs through `unpdf`. Images, audio, video and archives are
  refused with their type.
- **Answers are data:** the answer model gets the question first and the page between `<page>`
  delimiters it cannot close, with no tools. Every result is labelled web data, and mypi's own notes
  (source, cut notice) come before the page, so a page cannot forge them.
- **Old releases:** Pi processes still running a release that loads `pi-web-access` reread
  `web-search.json` on every search, so it stays a managed file until those releases are pruned. A
  standalone `pi-web-access` package entry is superseded like `pi-google-workspace`, since its tools
  would clash with ours.

## What is in v1

| Gap | Plugin (pinned) | Narrowing |
|---|---|---|
| Web search and fetch | mypi's `extensions/web.ts` | Search through an inference hub's OpenAI Responses `web_search`; see "Web tools are mypi's own". |
| Subagents | mypi's `extensions/tasks.ts`, `agent.ts` | See "Subagents are mypi's own". |
| Todo list | mypi's `extensions/todo.ts` | Whole-list `todo_write`; see "The todo tool is mypi's own". |
| Background shell commands | mypi's `extensions/shell.ts` | See "Background commands are mypi's own". |
| Goals | mypi's `extensions/goal.ts` | See "Goals are mypi's own". |
| Google Docs, Sheets, Slides | `pi-google-workspace` (ours, git dependency) | Its extension via the manifest; its MCP server via the managed `mcp.json` entry. Replaces the current separate install. |

Search, todo, background commands and subagents were checked live in RPC mode (no UI) on Pi 1.9.1;
`pi-google-workspace` is already in daily use.

## Configuration ownership

mypi writes only Pi's own config locations, never a plugin's private folder elsewhere.

Plugins read their configuration from Pi's agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`),
which also holds the user's sign-ins and models, and some plugins write back to the same files
(pi-web-access's curator saved `web-search.json`; Pi's `/mcp` saves `enabled`/`exposure`). So `mypi`
never owns a whole file. It owns **leaf keys**:

| File | Template | Managed leaves |
|---|---|---|
| `settings.json` | `config/settings.json` | the `mypi` entry in `packages` |
| `web-search.json` (resolved like pi-web-access: `PI_CODING_AGENT_DIR`, then `$XDG_CONFIG_HOME/pi`, then the agent dir; kept only for running releases that still load pi-web-access) | `config/web-search.json` | every leaf in the template |
| `mcp.json` | `config/mcp.json` | `mcpServers.google.command` / `args` / `description`; `exposure` only if absent |

A leaf is a scalar or an array; objects are walked. Rules for `scripts/apply-config.mjs`:

- **Enforced on every run:** a managed leaf is set to the template value (templates may use
  `${MYPI}` for the installed package path). Change a managed value in `config/`, not by hand.
- **Prior values are recorded** in `~/.pi/agent/.mypi/state.json` the first time a leaf is taken
  over (value, or "absent"). `--uninstall` restores exactly those, removes the `mypi` package entry
  and restores package entries `mypi` superseded.
- **Superseded packages:** a `packages` entry for `pi-google-workspace` (which `mypi` bundles) or
  `pi-web-access` (which `mypi` replaced) is removed and recorded.
- **Safe writes:** `settings.json` is written under the same `proper-lockfile` lock Pi uses; every
  file is written temp-file-then-rename on the symlink's real path, keeping the original mode
  (`mcp.json` stays `0600`). Each run first copies the files it will change to
  `~/.pi/agent/.mypi/backups/<timestamp>/` (mode `0700`), keeping the newest 10.
- `--dry-run` prints the leaf changes and writes nothing. Re-running is idempotent.
- No secrets: keys are `!command` sources that read Pi's own `auth.json` at request time.

## One-command install, and upgrades that do not break running Pi processes

```sh
git clone git@github.com:mxinO/mypi.git && mypi/install.sh
```

An RPC host may keep Pi workers running for hours, on several machines sharing one home directory, and the plugins
load modules lazily from `node_modules`. Reinstalling in place (`npm ci` deletes `node_modules`)
would break them. So `install.sh` (also the update command, after `git pull`):

1. Checks `node`, `npm` and `pi` versions against `package.json` `engines`.
2. Copies the repo's tracked and unignored files into a new release directory
   `~/.pi/mypi/releases/<timestamp>-<sha>/` and runs `npm ci` there, then
   `npx patch-package --error-on-fail --error-on-warn` as an explicit step.
3. Runs the offline tests in the release (manifest, config, contract). Any failure stops here and
   leaves the active release untouched.
4. Atomically repoints `~/.pi/mypi/current` at the new release, then runs `apply-config`, which
   registers `~/.pi/mypi/current` in `settings.json` `packages`.
5. Prunes releases older than the newest three **and** older than 7 days, so a long-running
   process keeps the files it already loaded.

## Upgrading a plugin

`npm run upgrade -- <pkg>@<version>`: bump the exact pin, refresh `package-lock.json`, re-apply
patches (a patch that no longer applies fails the run), run the tests, commit. Then `install.sh`.


## RPC hosts

None needed for v1: Pi workers started over RPC load the user's Pi settings, so on hosts sharing `~/.pi`
they get `mypi` like interactive `pi`. Later, a worker can be isolated with
`--no-extensions -e ~/.pi/mypi/current`.

## Tests

- **Manifest:** every manifest entry exists and is a file; no `node_modules/@earendil-works`.
- **Config (unit):** leaf merge, `${MYPI}` substitution, prior-value recording and `--uninstall`
  round trip, superseded package removal and restore, mode and symlink preserved, idempotence.
- **Contract (offline):** `pi --mode rpc --no-extensions --no-mcp -e <release>` with a temporary
  `PI_CODING_AGENT_DIR` holding the managed configs and a fixed environment; a test-only extension
  reports the registered tools and commands, which must equal the expected sets exactly. An
  upstream that adds a tool or command fails until we decide to keep or drop it.
- **Web (unit, with a local server):** address ranges, URL checks, redirects re-checked, domain
  lists, byte caps, timeouts, Responses JSON and stream parsing, key scrubbing, extraction.
- **Live (`MYPI_LIVE=1`, needs the user's `auth.json`/`models.json`, linked not copied):** one web
  search, web fetches (an answer, a cut page and its file, a refused local address), one todo update, a blocked forced `rm`, background commands and subagents (see their
  sections), each asserting the observable effect (a fresh source URL, todo state, a command's
  output file and notification, the child's answer).

## Later

- The hub's raw Perplexity search as a second `web_search` backend, once its contract is checked.
