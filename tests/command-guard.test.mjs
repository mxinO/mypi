// The forced-rm guard. Cases marked "codex" are ported from openai/codex
// codex-rs/shell-command/src/command_safety/is_dangerous_command.rs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasForcedRm, parseCommands } from "../extensions/command-guard.ts";

test("forced rm is blocked (codex)", () => {
	for (const script of [
		"rm -rf /",
		"rm -f /",
		"/bin/rm -fr /tmp/example",
		"rm -r -f /tmp/example",
		"rm --force /tmp/example",
		"rm /tmp/example -f",
		"sudo rm -rf /tmp/example",
		"env TARGET=/tmp/example rm -rf /tmp/example",
	]) assert.equal(hasForcedRm(script), true, script);
});

test("forced rm inside shell syntax is blocked (codex)", () => {
	for (const script of [
		"printf x | rm -rf /tmp/example",
		"if test -d /tmp/example; then rm --force /tmp/example; fi",
		'rm -rf "$TARGET" >/dev/null',
		'for target in /tmp/a /tmp/b; do rm -r -f "$target"; done',
		'echo "$(rm -rf /tmp/example)"',
		"bash -c 'rm -rf /tmp/example'",
		"trap 'rm -rf /tmp/example' EXIT",
		`for a in '-C5a25KeRr' '--' '--json' '--bogus'; do HOME=$(mktemp -d) MDE_URL=http://127.0.0.1:1 MDE_TOKEN=x node cli/mde.cjs ls "$a" >/tmp/mde-review-out 2>/tmp/mde-review-err; code=$?; printf '%s\\t%s\\t%s\\n' "$a" "$code" "$(tr '\\n' ' ' </tmp/mde-review-err)"; rm -rf "$HOME"; done`,
	]) assert.equal(hasForcedRm(script), true, script);
});

test("forced rm in other places a shell runs it is blocked", () => {
	for (const script of [
		"cd build\nrm -rf out",
		"make clean && rm -rf dist",
		"(cd x; rm -rf y)",
		"{ rm -rf y; }",
		"FOO=1 rm -rf y",
		"echo `rm -rf y`",
		"x=$(echo a; rm -rf y)",
		"sh -lc \"cd /tmp && rm -rf y\"",
		"true || rm -rf y",
		"nohup rm -rf y &",
		"rm -rf y 2>&1 | tee log",
		"rm \\\n  -rf y",
		"cat <<EOF > x\nhello\nEOF\nrm -rf y",
	]) assert.equal(hasForcedRm(script), true, JSON.stringify(script));
});

test("non-forced or non-literal rm is allowed (codex)", () => {
	for (const script of [
		"rm -r /tmp/example",
		"rm -- -f",
		"echo 'rm -rf /tmp/example'",
		"cmd=rm; $cmd -rf /tmp/example",
		"env TARGET=/tmp/example rm -r /tmp/example",
		"trap 'echo rm -rf /tmp/example' EXIT",
	]) assert.equal(hasForcedRm(script), false, script);
});

test("ordinary commands are allowed", () => {
	for (const script of [
		"git status && npm test",
		"grep -rf patterns.txt src",
		"ls -la # rm -rf everything",
		"echo \"rm -rf y\"",
		"git rm -f stale.txt",
		"find . -name '*.tmp' -print",
		"echo '$(rm -rf y)'",
		"cat <<< 'rm -rf y'",
		"docker rm -f container",
		"cat > clean.sh <<'EOF'\nrm -rf build\nEOF",
		"cat <<-EOF > x\n\trm -rf build\n\tEOF\nls",
	]) assert.equal(hasForcedRm(script), false, script);
});

test("deeply nested wrappers fail closed (codex)", () => {
	assert.equal(hasForcedRm(`${"env ".repeat(8)}rm -rf /tmp/example`), true);
	assert.equal(hasForcedRm(`${"env ".repeat(9)}ls`), true);
	assert.equal(hasForcedRm(`${"env ".repeat(8)}ls`), false);
});

test("parseCommands splits commands and drops quotes, comments and redirection targets", () => {
	assert.deepEqual(parseCommands("a 'b c' \"d\"e # x\nf > out 2>&1 | g"), [["a", "b c", "de"], ["f"], ["g"]]);
});
