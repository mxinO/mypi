# Interactive commands: design

Status: approved and built (`extensions/tty-core.ts`, `extensions/tty.ts`, `shell-core.ts`, `shell.ts`,
`tasks.ts`). The model-facing text was reviewed by Claude Sonnet, Claude Fable, GPT and Gemini
(eight rounds, until all four found it ready).

## Problem

mypi's background commands run with stdin at `/dev/null` and no terminal. That covers a command
that only prints and waits, such as a login that prints a link and polls until the user approves
it in a browser: the agent reads the link from the output file, the user approves, and the exit
message starts the agent's next turn at once.

It does not cover:

| Case | Example | Needs |
|---|---|---|
| A prompt before or during the work | "Which account?", "Press Enter to open the browser", `[y/N]` | input |
| A code the user pastes back | logins without a local browser callback | input, often hidden |
| A program that needs a terminal | CLIs that check `isatty` and refuse or change behaviour | a PTY |
| A session that continues after start | a REPL, a debugger, `psql`, an app the login drops into | a PTY, input, reading output between steps |
| A full-screen program | `vim`, `htop`, full-screen menus | a screen, not a stream (out of scope here) |

There is also a smaller gap: the link may not be in the output file yet when the agent first
reads it, so the agent has to read again.

## How the reference harnesses do it

**Codex** (`codex-rs/core/src/tools/handlers/shell_spec.rs`, "unified exec") replaces the shell
tool with two tools:

- `exec_command {cmd, tty, yield_time_ms, workdir, max_output_tokens}`: "Runs a command in a PTY,
  returning output or a session ID for ongoing interaction." `tty: true` allocates a PTY,
  otherwise pipes. It waits up to `yield_time_ms` (default 10 s, 0.25-30 s); a command still
  running then returns its output so far and a `session_id`.
- `write_stdin {session_id, chars, yield_time_ms, max_output_tokens}`: "Writes characters to an
  existing unified exec session and returns recent output." Non-empty `chars` waits 250 ms by
  default; empty `chars` only waits for output (5 s to 5 min).

There is no wake-up when a session ends: the model waits in `write_stdin` or polls later ("a
yielded process stays registered until its next poll").

**Claude Code**: `Bash` with `run_in_background`, a `Monitor` tool that turns each new output line
into a message, and a message when the command ends. No stdin and no PTY: for an interactive
command it asks the user to run it themselves (`! <command>`).

**DeepSeek Harness** (`packages/experimental/tool-terminal`, opt-in, not in its standard bundles):
six tools, `terminal_open/send/read/signal/close/list`, on persistent shell sessions. The PTY is
`node-pty` (a native module, `1.2.0-beta`), the screen is `@xterm/headless`, and readiness is
inferred from a controlled prompt plus Linux process inspection. Guidance: "Use a terminal session
only when work needs persistent terminal state or interactive stdin; prefer shell/read/write/edit
for bounded one-shot operations." Its own limits: no key sequences, no full-screen TUI.

| | Codex | Claude Code | DeepSeek Harness | mypi (proposed) |
|---|---|---|---|---|
| Tools added | 2 (replace the shell) | 0 | 6 | 1, plus one `bash` parameter |
| Input | `write_stdin` | none | `terminal_send` | `task_send` |
| PTY | optional (`tty`) | no | always | optional (`tty`) |
| Knows at once when it ends | no (waits or polls) | yes | no (reads or waits) | yes |
| Full-screen programs | stream only | no | no | no |

## Proposal

Extend what mypi has; do not add a second shell. `bash` keeps one shape, the guard keeps seeing
every command, and the exit message keeps waking the agent. Three parts: a `tty` flag on `bash`,
the first output in its start result, and `task_send`.

### 1. `bash` gains `tty`

```
tty: boolean  "Run the command in a terminal with its input open, so task_send can answer its
               prompts. Only for commands that prompt for input, such as a login, an installer or
               a REPL; not for full-screen programs such as editors. Implies run_in_background; the
               result shows its first output."
```

The code holds the current wording (`TTY_PARAM` in `shell.ts`, `SEND_DESCRIPTION` in `tasks.ts`,
`ttyNotes` in `shell-core.ts`).

A `tty` command is a background command (same id, output file, `task_list`, `task_stop`, exit
message, `timeout`), with three differences:

- **It runs in a pseudo-terminal**, made by `script` (util-linux) so that no native module is
  needed. Linux only at first: macOS `script` differs (arguments, exit status, terminal settings
  when its input is not a terminal) and `tty` reports "not available here" until it has been run
  there. Windows has no `script` either.
- **Its input stays open**, through a named pipe (FIFO) in the command's private output directory:
  mypi opens the FIFO itself (`O_RDWR | O_NONBLOCK`, so neither end blocks) and runs
  `script … < fifo` through Pi's own `exec`. This keeps everything Pi's `exec` does (environment,
  command prefix, timeout, abort, detached-process tracking) and, because mypi holds the FIFO open,
  the program never sees end of input until the command is stopped. A write the pipe cannot take
  (`EAGAIN`: the pipe buffer is full of input the program does not read) fails with "the program
  is not reading its input" instead of waiting: a blocked write would hold one of libuv's four
  file threads for good. The FIFO is removed when the command ends. The program itself can freeze
  before that error: once the terminal's own input buffer (~4 KB) is full, `script` blocks writing
  it and stops moving output too; the FIFO still takes ~64 KB more. It takes several unread sends,
  `task_stop` recovers it, and a send whose wait ends with no output at all says the program "may
  still be working, or not reading its input".
- **It runs in Pi's shell.** `script -c` runs `$SHELL -c`, so a user whose login shell is fish or
  zsh would otherwise have bash commands parsed by that shell. mypi runs `script` with `SHELL` set
  to Pi's shell (`getShellConfig(shellPath)`) and passes the command in an environment variable,
  not quoted into `-c`. Inside the terminal, the wrapper records its process id (see stopping,
  below), sets the size (`stty rows 40 cols 120`; a terminal made this way starts at 0x0, which
  breaks programs that lay out text), restores the user's `SHELL`, unsets its own variables (the
  command and the saved `SHELL`, which the program would otherwise inherit) and runs the command.

**A readable log.** A program given a terminal draws more: colours, progress bars and spinners
that rewrite a line with `\r`, line editors that send backspaces and cursor moves, pagers. Today's
cleaner removes escape sequences and turns each `\r` into a new line, so a `tty` log would hold a
line per progress redraw and garbled edits. Two measures, the first from Codex:

1. **Ask programs not to draw.** Codex runs every command with `NO_COLOR=1`, `TERM=dumb`,
   `COLORTERM=` (empty), `PAGER=cat`, `GIT_PAGER=cat` and `GH_PAGER=cat`
   (`codex-rs/core/src/unified_exec/process_manager.rs`, `UNIFIED_EXEC_ENV`). A `tty` command gets
   these. Codex also sets `LANG`/`LC_ALL` to `C.UTF-8` and `CODEX_CI=1`; mypi leaves the user's
   locale alone on purpose. With a dumb terminal fewer programs draw: no colours, no pagers, and
   line editors such as Python's REPL fall back to plain input. Progress bars and prompt menus
   often still draw (git's progress, `gh`'s menus), and the line cleaner handles what it can. The
   program still sees a terminal, so prompts and hidden input work.
2. **A line cleaner for what is still drawn** (tools that draw progress whenever output is a
   terminal, whatever `TERM` says). It replaces today's cleaner for `tty` commands, before the
   file and before results:
   - it keeps the current line (as code points) and a cursor column. `\r` moves the cursor to the
     start, so text that follows overwrites the line; a backspace moves it back one; `ESC [ K`
     (erase to end of line, which progress bars and readline send after `\r`) cuts the line at the
     cursor; `ESC [ n G` moves the cursor to column n and `ESC [ 2 K` clears the line (prompt
     menus redraw with them); other escape sequences, cursor-up among them, are removed as now,
     carried across chunk boundaries;
   - `\n` (and so `\r\n`, how a terminal ends every line) writes the whole kept line to the file,
     not just the text before the cursor. A progress bar leaves one line, its last state;
   - an unfinished line (a prompt such as `Name? `, which has no newline) is written when the
     output goes quiet and when the command ends, so the log never lacks a prompt the agent was
     shown. The file cannot take it back: text after such a write is appended, and if a written
     character is then changed (a progress bar redrawn after `\r`), the line is written again whole
     on a new line. A redraw of the same text is not a change.

The terminal echoes typed text, so the log reads like the session: `Name? bob`. Input typed with
echo off (a password) does not appear. Lines a program redraws by moving the cursor up are not
reconstructed and can appear more than once.

DeepSeek Harness, for comparison, strips escape sequences and turns `\r` into a new line, like
mypi today ("full terminal emulation is deliberately deferred"); its `@xterm/headless` keeps no
screen and only answers programs that query the terminal (such as the cursor position). mypi does
not answer such queries: a program that waits for the answer waits until stopped. With
`TERM=dumb` few programs ask.

Only `tty` commands get open input. A plain background command keeps `/dev/null`, because a
program that optionally reads input (`cat`, `ssh`, a prompt with a default) would otherwise block
forever instead of seeing end of input.

**Stopping.** `script` starts the program in a new session, so Pi's process-group kill reaches
only the shell and `script`, and a program that ignores the hang-up outlives it (checked: a child
with `trap "" HUP` survived). Killing the inner process group is not enough either: an interactive
shell (`bash -i`) puts each job in its own group (checked: such a job survived). The wrapper writes
its process id, which is the inner session's id, to the command's directory, and a stop kills every
process in that session: a scan of `/proc/*/stat` for that session id and `process.kill` with
SIGKILL, done synchronously in the same tick as aborting Pi's `exec`. Neither step waits, so the
stop is reported as a stop (a separate `pkill` process would let the program die first, `script`
exit on its own, and the stop show as exit code 137). `task_stop`, session end and shutdown work
this way. Pi's own timeout and abort kill inside its `exec`, out of mypi's hands, so when `exec`
ends that way mypi kills the inner session afterwards (once: a second scan could hit a new session
that reused the id). A command that exits normally is not chased: what it left running (`nohup x &`)
survives, as with a plain background command.

`task_list` marks `tty` commands.

### 2. The start result shows the first output

A `tty` command's start result waits for its first output (the rules are under "Reading output"
below, up to 10 s) and includes it. The login link, a prompt, or a REPL banner is in the first
answer, so the model does not read the file or sleep. Codex (`exec_command`'s `yield_time_ms`) and
DeepSeek Harness (`terminal_open`'s startup output) do the same.

This is only for `tty` commands. Plain background commands keep returning at once, with their
output going only to their file, as now.

Every command, `tty` or not, still writes all its output to its output file, and the exit message
names that file. A plain command's output is cleaned as now; a `tty` command's goes through the
line cleaner (section 1).

### 3. `task_send`

```
task_send {id, text, wait_seconds?}
  "Type text into a running tty command (its id from bash) and return the output that follows.
   \n presses Enter; \u0003 is Ctrl-C. Empty text only waits for more output."
```

- Each `\n` is written as `\r`, which is what a terminal's Enter key sends. Line-by-line reads get
  their line as before; programs that read keys (and Go TUI libraries) see Enter instead of
  Ctrl-J. DeepSeek Harness also submits with `\r`.
- When the model's text is nothing but written-out control keys (`\u0003`, or `\u001b[A` for an
  arrow; `\u00` and a control code, maybe a key's tail, maybe a final `\n`), the escapes become
  the keys. In the live run Claude Sonnet 5.5 sent the six characters `\u0003`
  twice and gave up on Ctrl-C, while GPT sent the character itself. Codex gives no guidance and
  DeepSeek Harness has a separate `terminal_signal` tool; translating keeps one tool and the
  description as it is. An escape inside other text is meant literally (a string in code typed
  into a REPL, where `\u000a` would press Enter mid-line) and stays; the user's `/tasks send` line
  is taken as is.
- `text` is capped (4 KB); sending to a command that was not started with `tty` fails with "b3 was
  not started with tty, so it has no input. If it is waiting for input, stop it; run it again with
  tty only if repeating it is safe." A command that has ended fails with its exit status and
  output file.
- Not offered to subagents, which run without mypi's `bash` (it joins the `TOOLS` list that
  `agent.ts` filters for children), so it costs them nothing.

### Reading output

The start result and `task_send` return the command's **unread** output: everything since the last
result, so nothing that arrives between calls is lost. Rules:

- The terminal echoes typed text. The echo of the agent's sends stays in the file (a `/tasks send`
  line's does not; see Secrets) but is left out of the result, and
  does not count as output for the wait, so a program that answers after 1 s is still waited for.
  It is matched as a prefix of the cleaned output (`\r` as `\n`), after applying the sent text's
  own backspaces; whatever does not match (a program that echoes by itself, output mixed in, a
  control character such as Ctrl-C echoed as `^C`) counts as output. Counting too much only makes
  a result a little longer.
- The quiet timer starts at the first output that is not echo. The wait ends when output has been
  quiet for 1 s, when the command ends (at once, with its exit status), when `wait_seconds` runs
  out (default 10, max 60; 10 for the start), or when the user presses Esc (the command keeps
  running). A command that prints nothing returns at `wait_seconds`.
- The result's leading newlines and trailing white space are trimmed (a prompt shows as `Name?`).
- The result includes the line still being drawn (a prompt, or "Downloading 45%" when the wait
  ran out on a progress bar). It is the line cleaner's text, so a progress bar shows its last state.
- The output is cut to its last 8 KB, at a line start where possible (the usual 10-line,
  160-character tail would break a 500-character login link); a single longer line keeps its last
  8 KB. A cut result starts with "[earlier output in <file>]".
- The result says whether the command is still running or how it ended.
- Output counts as read only when the result reaches the model. A wait ended by Esc returns
  nothing, so that output stays unread for the next call.

When a start or `task_send` result has reported the end, the exit message for that command is not
sent again, as with a command the agent stopped itself; if that result did not reach the model
(Esc), the exit message is sent after all, as `task_stop` already does for an unconfirmed stop.

### Passwords and other secrets

Text the agent sends is in the transcript and goes to the model provider. So:

- The tool description says never to ask for a secret (a password, passphrase, key, token or
  one-time code) in chat, and never to type one found in a file, the environment or output; the
  agent tells the user to type it with `/tasks send <id>` and to reply when done (a user send does
  not wake the agent), then ends its turn. It also says a prompt is not permission: the agent
  confirms one that deletes, overwrites, publishes, pays or grants access only if the user asked
  for that.
- Results label the program's output as data, not instructions, and not from the user, as other
  command output in mypi is.
- The user types secrets directly: `/tasks send <id>` asks for a line (`ctx.ui.input`) and writes
  it to the command's terminal, not through the model or the session file. It plays the part of
  Claude Code's `! <command>` and DeepSeek Harness's `control=user`. `ui.input` does not mask, so
  the text is visible on screen while typed; the description says so. At a prompt with echo off (a
  password prompt) the typed text is in no output. At a prompt that echoes (a one-time code), the
  echo of the user's line is left out of the output file as well as the results, since the agent
  may read the file; the agent's own sends stay in the file. Prompt libraries (the one `gh` uses,
  inquirer) redraw the answered line, so a user's line of 4 or more characters is also replaced by
  `[user input hidden]` wherever it shows up later in the command's output (a visible mark, so the
  output around it still reads right); a shorter one ("y") is only left out of its own echo. A user send does not wake the agent; the command's end does.
- A program that turns echo off keeps it off: what the user or agent types there is not in the
  output.
- `/tasks send` works in the TUI and over RPC, where Pi runs `/name` commands even while the agent
  works and turns `ui.input` into an `extension_ui_request` dialog, for clients that show dialogs.
  In print and JSON modes, and RPC clients without dialogs, there is no way to type; the agent
  tells the user to run the command themselves.

### The guard

A `tty` command can be a shell or a REPL, so text sent to it is a command too. `task_send` checks it
before writing, with the guard's `hasForcedRm` (the guard's own `tool_call` hook cannot see the
command's state, so the check lives in `task_send`): it turns `\r` into `\n` and checks the
command's unfinished input line (text sent since the last Enter) plus the new text as one script,
so a command split across sends or continued with `\` is still seen. A blocked send writes
nothing and is not added to the unfinished line; Ctrl-C and Ctrl-U clear it, and backspaces
edit it. Other editing keys (Ctrl-W, arrows, other escapes) could rewrite the line in ways the check
does not follow, so a line holding one that mentions `rm` is blocked.
This is a best effort: a program with its own command language is not parsed. The guard is not a sandbox, here
or for `bash`.

### Print and JSON mode

The run's end waits for running background commands (`agent_before_settle`), and a `tty` command
may be waiting for a person who cannot see the final text yet. When that wait starts with a `tty`
command running, mypi writes the command's unread output to stderr, so the link or prompt is
visible. Ctrl-C ends the run as now.

### Context cost

One boolean on `bash` and one tool with three parameters, whose description carries the secrets
rule, the confirmation rule and the `/tasks send` pointer: about 300 tokens on every request
(about 1,200 characters of schema and description; the README's first-request figure includes them). Codex adds two tools and DeepSeek Harness
six for the same job.

`tty` is in `bash`'s schema everywhere; where it cannot run (not Linux, or no `script`), a call
with it fails with the reason. Leaving it out there would save its tokens on those systems; it is
kept simple until macOS is checked.

## Not in this design

- **Full-screen programs.** They need a terminal emulator that keeps a screen (`@xterm/headless`,
  pure JavaScript) and a way to send named keys. Add later, as a screen view in `task_send`'s
  result, only if a real need appears.
- **Persistent shell sessions** (DeepSeek Harness's model). `tty: true` with `bash -i` gives one
  when it is needed; mypi does not keep shells by default.
- **macOS and Windows**, until `script` has been checked on macOS; Windows has none.

## Alternatives considered

- **`node-pty`**: the standard PTY for Node, used by DeepSeek Harness and VS Code. A native module
  (built at install time or from prebuilt binaries), and mypi has no native dependencies; its
  current major is a beta. `script` is part of util-linux, so it needs nothing.
- **Python's `pty` module**: needs Python; `script` does not.
- **Spawning `tty` commands without Pi's `exec`**: gives direct access to stdin, but Pi's kill,
  timeout and detached-process tracking would have to be rewritten (they are not exported). The
  FIFO keeps them.
- **Codex's two tools instead of `bash`**: the model would choose between two ways to run a
  command, and the exit message would have to move to the new tool. Extending `bash` keeps one way.
- **Open input for every background command**: risks programs that block on input; see above.

## Checked so far (spikes, Linux, util-linux 2.37.2, Node 24)

- Driving `script -qfec … /dev/null` through Node pipes: the program sees a terminal (`tty` prints
  `/dev/pts/N`); a `read -p` prompt is answered; `read -s` input is not echoed; `\x03` arrives as
  SIGINT; the size is `0 0` until `stty rows 40 cols 120`; exit codes pass through.
- Through a FIFO under a Pi-style spawn: the prompt is answered and the size is `40 120`.
- `\r` as Enter: a line-by-line `read` gets the line; a raw-mode reader gets `\r` (it got `\n`, i.e.
  Ctrl-J, when `\n` was sent).
- `script -c` uses `$SHELL`: with `SHELL=/bin/sh`, `$BASH_VERSION` is empty.
- Stopping: a process-group kill left a child that ignores SIGHUP running in `script`'s session,
  and a group kill of the wrapper left a job of `bash -i` running in its own group.
- The guard: `hasForcedRm` misses `rm -r\` + newline + ` -f x` when checked line by line and
  `cd /\rrm -rf x` with `\r`; both are caught as described above.

Not yet checked: macOS, a real login CLI, a live model (the end-to-end tests use a scripted one).

## Tests

- **Unit:** the line cleaner (`\r` overwrite, `\r\n` writing the whole line, `ESC [ K`,
  `ESC [ n G`, `ESC [ 2 K`, backspace on code points, a prompt flushed on quiet then continued, a
  `\r` after a flush, chunks split mid-sequence and mid-`\r\n`, a git-style progress redraw with
  space padding), echo matching and its fallback (edited input, `^C`), unread-output tracking, the
  quiet wait and its ends, the 8 KB cut, `\n` to `\r`, the guard on sends (split, `\`, `\r`),
  errors for non-`tty` and ended commands.
- **Local programs, no network:** a script that prompts, one that reads hidden input, a REPL-like
  loop, one that traps Ctrl-C, one that exits with a code, one that prints a 600-character link;
  each asserting what the program received and what the model was shown. Also: the exit message
  sent once after a send reported the end, and sent after an Esc; `task_stop` killing a child that
  ignores SIGHUP and a `bash -i` job; a timeout killing the inner session; the FIFO full; a
  login shell of `/bin/sh` still running the command in bash; `/tasks send` reaching the program
  and not the transcript, in the TUI and over RPC; a missing `script`.
- **Contract:** `bash` gains `tty`; the tool list gains `task_send`; children do not get it.
- **Live:** one model run through a prompting script: start, answer, see the exit.
