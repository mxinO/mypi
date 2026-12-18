# Rules for agents working on mypi

This repository is public. Everything in it is public too: code, tests, docs, commit messages,
PR descriptions and comments, and release notes.

## Nothing private
- No internal or private information anywhere above: hostnames, cluster or project names,
  company-internal model endpoints or model ids, paths from a personal machine, email addresses,
  tokens or keys. When in doubt, leave it out and ask.
- Examples and tests use placeholders: `example.com`, `/home/user`, `sk-test`.
- No real session transcripts, logs or tool output as test fixtures; write synthetic ones.

## Project rules
- mypi bundles no outside plugins. Dependencies are pinned to exact versions.
- Text the model reads (tool descriptions, notes, prompts, errors) is reviewed by several models
  for clarity before it is merged, and must not make the agent less careful.
- Keep the prompt cache: the system prompt and tool list do not change during a session; what
  changes is appended as a message.
- `npm test` and `node scripts/check.mjs` pass before every change.
- Design and the rest of the rules: [DESIGN.md](DESIGN.md).
