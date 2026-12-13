# mypi

A full-featured [Pi](https://pi.dev) harness: the tools Claude Code and Codex give their models,
as Pi extensions of its own. Each is held to the context those harnesses spend on the same job: a
session's first request is ~3.6k tokens, against ~1.3k for Pi alone. It bundles no outside plugin;
install others (Google Workspace, for example) as separate Pi packages. Design and rules:
[DESIGN.md](DESIGN.md).

| Adds | From | Tools the model sees |
|---|---|---|
| Web search and fetch (like Claude Code's `WebSearch`, `WebFetch`), search through your own OpenAI Responses endpoint | mypi (`extensions/web.ts`) | `web_search`, `web_fetch` |
| Subagents (like Claude Code's and Codex's: background, same harness, fork, worktree) | mypi (`extensions/tasks.ts`, `agent.ts`) | `agent`, `agent_send`, `task_stop`, `task_list`, `/tasks` |
| Goals (like Codex's and Claude Code's `/goal`: work across turns until done; waits for background tasks) | mypi (`extensions/goal.ts`) | `/goal`; `update_goal` only while a goal runs |
| Todo list (whole-list, like Codex and Claude Code) | mypi (`extensions/todo.ts`) | `todo_write` |
| Background shell commands (like Claude Code's: `run_in_background`, notified when they end) | mypi (`extensions/shell.ts`) | `bash` gains `run_in_background`; `task_stop`, `task_list`, `/tasks` shared with subagents |
| Guard against forced `rm` (like Codex), plus one rule on irreversible actions | mypi (`extensions/command-guard.ts`) | none (checks `bash` commands, foreground or background) |

## Install, update, remove

mypi installs with Pi's own package manager, pinned to a release tag:

```sh
pi install git:git@github.com:mxinO/mypi@v0.1.0
```

Needs Node >= 22.19 and Pi 1.10.0 (the version the tests run on). Pi clones the repository to
`~/.pi/agent/git/github.com/mxinO/mypi`, installs its dependencies and adds the source to `packages`
in `~/.pi/agent/settings.json`. New Pi sessions load mypi; running ones keep what they loaded.

- Update: `pi install` the new tag; it replaces the old one. A pin is a tag or a full commit
  SHA (Pi cannot fetch a short one), and `pi update` leaves a pin where it is.
- Remove: `pi remove git:git@github.com:mxinO/mypi`.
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
npm run test:live   # real web search, todo, guard, background commands and subagents (uses your model;
                    # MYPI_LIVE_MODEL=<id> picks another model of the same provider)
```

## Notes

- Background command output goes to `$TMPDIR/mypi-<uid>/<session id>/b1.log`, left to the system's
  temporary-file cleanup.
