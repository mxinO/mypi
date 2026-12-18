# mypi

**Pi, as a full coding harness.** [Pi](https://pi.dev) is a fine minimal agent: four tools
(`read`, `bash`, `edit`, `write`) and an extension API. What it lacks is what Claude Code and Codex
give their models: web search, subagents, background and interactive commands, goals, scheduled
prompts and a todo list. mypi adds them, as one Pi package.

## Why

mypi began as a way to replace a set of popular Pi plugins (web, subagents, background commands,
todo) that were hard to rely on with today's models:

- **They cost context.** With them, a session's first request was ~7.1k tokens. With mypi it is
  ~4.3k (Pi alone: ~1.3k).
- **They worked differently from what models are trained on.** Todo items were edited by id, while
  Codex, Claude Code and DeepSeek Harness send the whole list every time, which models know and
  which cannot drift.
- **Some failed in use.** A subagent could run without the safety guard, and a background
  command's "finished" notice could be lost after Esc or at the end of a run.

Checking each feature against what Claude Code and Codex do turned up gaps that no plugin covered:

- a file edited without being read first, or changed since it was read;
- a subfolder's AGENTS.md or CLAUDE.md never seen, since Pi loads only those from the working
  folder up;
- the goal, running commands and schedules forgotten after a compaction;
- commands that wait for input (a login, a prompt, a REPL), with no way to answer them;
- a forced `rm` or an irreversible git command with nothing to stop it;
- a prompt cache lost when the system prompt or tool list changes mid-session;
- a model that does not know today's date, or that the user pressed Esc;
- commands that cannot use the login shell's functions, such as `conda` and `module`.

mypi fills all of them, as one Pi package.

## What makes mypi different

- **Built from the harnesses models are trained with.** Each tool follows what Claude Code, Codex
  and DeepSeek Harness do for the same job, and is held to the context they spend on it.
- **Wording reviewed by several model families.** Every tool description and message the model
  reads was reviewed by GPT, Claude and Gemini models until all of them found it clear, and none of
  it may make the agent less careful.
- **Tested for effects.** Tests check what actually changed (a file, a task's output, a goal's
  state), not that a call returned. A contract test pins the exact tools and commands a session
  gets, and `npm run test:pi` checks a new Pi version before you upgrade. The live suite passes on
  Claude, GPT and Gemini models.
- **Keeps the prompt cache.** The system prompt and tool list stay the same for the whole session,
  and what changes (a new day, a goal, a scheduled prompt, a note after Esc) is appended as a
  message. Pi rebuilds the request head on a prompt or tool change for most models, which would
  re-read the whole conversation uncached.
- **Small and self-contained.** Only mypi's own code and five pinned libraries, no copy of Pi, and
  nothing in your config but its package entry. It bundles no outside plugin; install others
  (Google Workspace, for example) as separate Pi packages.

Design and rules: [DESIGN.md](DESIGN.md).

## What you get

| Feature | Tools the model sees |
|---|---|
| Web search and fetch, like Claude Code's `WebSearch` and `WebFetch`; search goes through your own OpenAI Responses endpoint | `web_search`, `web_fetch` |
| Subagents, like Claude Code's and Codex's: same harness, background, fork, worktree; up to 8 at once | `agent`, `agent_send`, `task_stop`, `task_list`, `/tasks` |
| Goals, like Codex's and Claude Code's `/goal`: work across turns until done; set by you, or by the model when you ask it to, as Codex's `create_goal` (an RPC host can take each lap as a run of its own with `MYPI_GOAL_LAP_RUNS=1`) | `/goal`; `goal_create`, `goal_update` |
| Scheduled prompts, like Claude Code's cron tools: once or recurring, such as checking back on a long job; in the TUI (an RPC host can enable them with `MYPI_SCHEDULES=1`); you are shown each one the model makes | `/schedule`; `schedule_create`; listed and deleted with `task_list`, `task_stop`, `/tasks` |
| Todo list, whole-list like Codex and Claude Code | `todo_write` |
| Background shell commands, like Claude Code's: notified when they end; a foreground command still running after 2 minutes moves to the background | `bash` gains `run_in_background` |
| Long output keeps its first and last lines, like Codex, with the whole output in a file | none (`bash`'s result) |
| Interactive commands, like Codex's: prompts, logins, REPLs in a terminal (Linux); you type secrets with `/tasks send` | `bash` gains `tty`; `task_send` |
| Guard against forced `rm`, like Codex, plus rules on irreversible actions and git | none (checks every `bash` command) |
| Read before edit, like Claude Code: `edit` and `write` refuse a file not read, or changed since | none (checks `edit` and `write`) |
| A subfolder's AGENTS.md or CLAUDE.md, like Claude Code: added with the first tool result that touches that folder (Pi loads only those from the working folder up) | none (added to a tool's result) |
| After a compaction, the active goal word for word and the background tasks still running and the schedules, as Codex and Claude Code keep them | none (a note after the summary) |
| Today's date, a note after Esc, and your login shell's functions (`conda`, `module`) in commands, like Codex | none |

The guards catch an agent's mistakes; they are not a sandbox, and a command written to get past them
may succeed. Run mypi where its tools may do what you could do yourself, or inside your own sandbox.

## Install, update, remove

mypi installs with Pi's own package manager, pinned to a release tag:

```sh
pi install git:github.com/mxinO/mypi@v0.5.3
```

Needs Node >= 22.19 and Pi 1.10.0 (the version the tests run on). Pi clones the repository to
`~/.pi/agent/git/github.com/mxinO/mypi`, installs its dependencies and adds the source to
`packages` in `~/.pi/agent/settings.json`. New Pi sessions load mypi; running ones keep what they
loaded.

- Update: `pi install` the new tag; it replaces the old one. A pin is a tag or a full commit
  SHA (Pi cannot fetch a short one), and `pi update` leaves a pin where it is.
- Remove: `pi remove` the source you installed, without the tag.
- Develop: `pi install /path/to/checkout` loads a checkout in place (run `npm ci` in it first).

mypi changes nothing else in `~/.pi/agent`. A standalone `pi-web-access` package clashes with
mypi's web tools; remove it first.

## Settings

Subagent models are yours to set: list the models a subagent may run on in `settings.json` (or a
project's `.pi/settings.json`), with an optional note the model sees. Without a list, subagents use
the parent's model and `agent` offers no model choice. Takes effect on the next start or `/reload`.

```json
"subagents": {
  "models": [
    { "id": "anthropic/claude-sonnet-5-5", "note": "strong coder" },
    "openai/gpt-6.2"
  ]
}
```

Web search needs your own service: mypi ships no endpoint or model. Set `mypi.web` in
`~/.pi/agent/settings.json` (a project's `.pi/settings.json` is not read, so a cloned repository
cannot choose where the key goes). `web_fetch` without a prompt works without it.

```json
"mypi": {
  "web": {
    "endpoint": "https://api.openai.com/v1",
    "model": "gpt-6.2",
    "answerModel": "gpt-6.2-mini",
    "authProvider": "openai",
    "blockedDomains": ["internal.example.com"]
  }
}
```

`endpoint`, `model` and `authProvider` are required; `endpoint` must speak the OpenAI Responses API
with the `web_search` tool, and the key of `authProvider`'s models in Pi is sent to it.
`answerModel` defaults to `model`; `allowedDomains` / `blockedDomains` limit `web_fetch`.

## Upgrading a dependency

```sh
npm install --save-exact undici@8.13.0 && npm test
```

The contract test (`tests/contract.test.mjs`) lists the exact tools and commands a session gets.
When an upstream adds one, decide whether to keep it (add it to the list) or configure it away.
Then commit, tag a release, and update.

## Tests

```sh
npm test            # manifest, unit tests, and an offline Pi session (contract)
npm run check       # type check against the Pi on PATH
npm run test:pi -- 1.11.0 [--live]   # all of the above on another Pi, before upgrading to it
npm run test:live   # real web search, todo, guards, background and interactive commands, subagents,
                    # goals and scheduled prompts (uses your model; MYPI_LIVE_MODEL=<id> picks another
                    # model of the same provider, MYPI_LIVE_SECOND_MODEL=<id> adds the subagent-model check)
```

## Notes

- Background command output goes to `$TMPDIR/mypi-<uid>/<session id>/b1.log`, left to the system's
  temporary-file cleanup.

## License

[MIT](LICENSE)
