# mypi

A full-featured [Pi](https://pi.dev) harness made of popular community plugins, narrowed down by
configuration, resource selection and (only when unavoidable) small patches. Each plugin is held
to the context Claude Code and Codex spend on the same job: a session's first request is ~3.6k
tokens, against ~1.3k for Pi alone. Design and rules: [DESIGN.md](DESIGN.md).

| Adds | From | Tools the model sees |
|---|---|---|
| Web search and fetch (like Claude Code's `WebSearch`, `WebFetch`), search through your own OpenAI Responses endpoint | mypi (`extensions/web.ts`) | `web_search`, `web_fetch` |
| Subagents (like Claude Code's and Codex's: background, same harness, fork, worktree) | mypi (`extensions/tasks.ts`, `agent.ts`) | `agent`, `agent_send`, `task_stop`, `task_list`, `/tasks` |
| Goals (like Codex's and Claude Code's `/goal`: work across turns until done; waits for background tasks) | mypi (`extensions/goal.ts`) | `/goal`; `update_goal` only while a goal runs |
| Todo list (whole-list, like Codex and Claude Code) | mypi (`extensions/todo.ts`) | `todo_write` |
| Background shell commands (like Claude Code's: `run_in_background`, notified when they end) | mypi (`extensions/shell.ts`) | `bash` gains `run_in_background`; `task_stop`, `task_list`, `/tasks` shared with subagents |
| Google Docs, Sheets, Slides | `pi-google-workspace` | MCP server `google` (deferred) |
| Guard against forced `rm` (like Codex), plus one rule on irreversible actions | mypi (`extensions/command-guard.ts`) | none (checks `bash` commands, foreground or background) |

## Install or update

```sh
git clone git@github.com:mxinO/mypi.git && mypi/install.sh
```

Needs Node >= 22.19, npm >= 12, `pi` on `PATH`, SSH access to GitHub (for `pi-google-workspace`),
and, for web search and `web_fetch`'s answers, a Responses endpoint set up under `mypi.web` (below).

`install.sh` builds a new release under `~/.pi/mypi/releases/`, runs the offline tests in it, then
points `~/.pi/mypi/current` at it and applies the configuration. Running Pi sessions keep the
release they loaded; new sessions get the new one. To update: `git pull && ./install.sh`.

- `./install.sh --dry-run` lists the configuration changes without making them.
- `./install.sh --uninstall` restores every configuration value mypi changed and removes
  `~/.pi/mypi`.

## What it changes in `~/.pi/agent`

Only the keys in `config/`, never whole files; everything else in those files is yours. Values a
key had before are recorded in `~/.pi/agent/.mypi/state.json` (for `--uninstall`), and each run
backs up the files it changes to `~/.pi/agent/.mypi/backups/`.

- `settings.json`: the `mypi` package entry (replacing a standalone `pi-google-workspace` or
  `pi-web-access` entry; do not install `pi-web-access` alongside mypi, its tools clash).
- `mcp.json`: the `google` server's command, arguments and description (`exposure` only if unset).

Managed values are re-applied on every install: change them in `config/` and reinstall.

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

## Upgrading a plugin

```sh
npm run upgrade -- undici@8.13.0   # exact version; re-applies patches and runs the tests
```

The contract test (`tests/contract.test.mjs`) lists the exact tools and commands a session gets.
When an upstream adds one, decide whether to keep it (add it to the list) or configure it away.
Then commit and run `./install.sh`.

## Tests

```sh
npm test            # manifest, configuration, and an offline Pi session (contract)
npm run test:live   # real web search, todo, guard, background commands and subagents (uses your model;
                    # MYPI_LIVE_MODEL=<id> picks another model of the same provider)
```

## Notes

- Background command output goes to `$TMPDIR/mypi-<uid>/<session id>/b1.log`, left to the system's
  temporary-file cleanup.
- Patches, if any, live in `patches/` (patch-package), each linking the upstream change that
  would make it unnecessary.
