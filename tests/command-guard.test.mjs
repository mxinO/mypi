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

test("forced rm the first review found unblocked is blocked", () => {
	for (const script of [
		"cat <(rm -rf /tmp/x)",
		"diff <(ls) >(rm -rf x)",
		"(( n = x << 2 ))\nrm -rf /tmp/a",
		"echo $'it\\'s' && rm -rf x",
		"cat <<EOF\n$(rm -rf x)\nEOF",
		"cat <<EOF\n`rm -rf x`\nEOF",
		"bash <<'EOF'\nrm -rf /tmp/a\nEOF",
		"sh -s <<-EOF\n\trm -rf /tmp/a\n\tEOF",
		"sudo -n rm -rf x",
		"sudo -u root rm -rf x",
		"sudo -- rm -rf x",
		"env -u HOME rm -rf x",
		"env -S 'rm -rf x'",
		"bash -c -- 'rm -rf x'",
		"command -- rm -rf x",
		"time -p rm -rf x",
		"exec -a n rm -rf x",
		"coproc rm -rf x",
		"builtin command rm -rf x",
		"function f { rm -rf x; }; f",
		"f() { rm -rf x; }; f",
		"rm -r --fo x",
		"ls | xargs rm -rf",
		"xargs -0 -n 1 rm -f < list",
		"find . -name '*.o' -exec rm -f {} +",
		"find build -type d -execdir rm -rf {} \;",
		"timeout 5 rm -rf x",
		"timeout -s KILL 5 rm -rf x",
		"nice -n 5 rm -rf x",
		"doas rm -rf x",
		"((cd a && rm -rf b) )",
		"((cd a; rm -rf b); ls)",
		"sudo bash <<'EOF'\nrm -rf /tmp/a\nEOF",
		"time bash <<'EOF'\nrm -rf /tmp/a\nEOF",
		"env X=1 bash <<'EOF'\nrm -rf /tmp/a\nEOF",
		"nohup bash <<'EOF' &\nrm -rf /tmp/a\nEOF",
		"if bash <<'EOF'\nrm -rf a\nEOF\nthen :; fi",
		"bash -s -- arg <<'EOF'\nrm -rf a\nEOF",
		"bash -euo pipefail <<'EOF'\nrm -rf build\nEOF",
		"bash -o pipefail <<'EOF'\nrm -rf build\nEOF",
		"bash -e -o pipefail -s <<'EOF'\nrm -rf b\nEOF",
		"bash -O extglob <<'EOF'\nrm -rf b\nEOF",
		"bash --rcfile /dev/null <<'EOF'\nrm -rf b\nEOF",
		"echo $((cd a && rm -rf b) )",
		"cat <<EOF\n$((cd a && rm -rf b) )\nEOF",
	]) assert.equal(hasForcedRm(script), true, JSON.stringify(script));
});

test("forced rm behind more wrappers, a remote shell or eval is blocked", () => {
	for (const script of [
		"sudo -iu root rm -rf /tmp/x",
		"sudo -u root -i rm -rf /tmp/x",
		"sudo -uroot rm -rf /tmp/x",
		"srun -Jtest rm -rf x",
		"setsid rm -rf x",
		"ionice -c 3 rm -rf x",
		"taskset -c 0-3 rm -rf x",
		"chrt -f 10 rm -rf x",
		"flock /tmp/lock rm -rf x",
		"flock -w 5 /tmp/lock -c 'rm -rf x'",
		"busybox rm -rf x",
		"srun -N 1 -p batch --gpus 8 rm -rf /scratch/x",
		"srun --partition=batch rm -rf x",
		"ssh host 'rm -rf /data/x'",
		"ssh -p 2222 -o BatchMode=yes host rm -rf x",
		"eval 'rm -rf x'",
		"eval rm -rf x",
		"su -c 'rm -rf x' root",
		"watch -n 5 'rm -rf x'",
		"timeout -s KILL 10 rm -rf x",
	]) assert.equal(hasForcedRm(script), true, script);
	for (const script of ["ssh host ls", "srun -N 2 python train.py", "eval \"$(ssh-agent -s)\"", "flock /tmp/lock make", "ssh host", "su - root"]) {
		assert.equal(hasForcedRm(script), false, script);
	}
});

test("forced rm the Codex review found unblocked is blocked", () => {
	for (const script of [
		"rm &>/dev/null -f x",
		"rm &>>log -rf x",
		"bash -Ec \"rm -f x\"",
		"sh -xEc 'rm -rf x'",
		"env -S rm -f x",
		"env -S 'rm -f' x",
		"env --split-string=rm -f x",
		"env -S 'sh -c' 'rm -rf x'",
		"env -S'rm -f' x",
		"env -iS'rm -f' x",
		"env -iS 'rm -f' x",
		"env -uSSH_AUTH_SOCK rm -rf x",
		"env -C/home/Sam rm -rf x",
		"env -u SOME rm -rf x",
		"env -iuSOME rm -rf x",
		"env -a x rm -rf y",
		"env --argv0 x rm -rf y",
		"env -aS rm -rf y",
		"env -S \"bash -c\" \"rm -rf x\"",
		"echo $((1 + $(rm -f x; echo 2)))",
		"(( n = $(rm -rf x; echo 1) ))",
		"cat <<EOF\n$((1 + `rm -f x`))\nEOF",
	]) assert.equal(hasForcedRm(script), true, JSON.stringify(script));
	for (const script of ["ls &>/dev/null -f x", "bash -C ./x.sh", "env -S 'ls -f' x", "env -S echo 'rm -f x'", "env -uSOMEVAR ls -f x", "env -C /home/Sam ls -f x", "env -S echo \"it's rm -f\"", "echo $((1 + $(echo 2)))"]) {
		assert.equal(hasForcedRm(script), false, script);
	}
});

test("text that only mentions rm -rf is allowed", () => {
	for (const script of [
		"git commit -m \"$(cat <<'EOF'\nDrop the rm -rf (it's unsafe)\nEOF\n)\"",
		"cat > clean.sh <<'EOF'\nrm -rf build\nEOF",
		"cat <<EOF > notes.md\nrun rm -rf build to reset\nEOF",
		"python - <<'EOF'\nprint('rm -rf x')\nEOF",
		"read -d '' X <<'EOF'\nrm -rf x\nEOF",
		"awk '{ print $1 }' f | sed 's/(/[/'",
		"echo $'a\\nb'",
		"[[ $a < $b ]] && echo less",
		"echo $((1 << 2))",
		"rm -I x",
		"rm -r x",
		"find . -name '*.o' -exec rm {} +",
		"ls | xargs rm",
		"command -v rm",
		"# rm -rf x\necho ok",
		"bash ./setup.sh <<'EOF'\nrm -f stale.log\nEOF",
		"bash -euo pipefail ./setup.sh <<'EOF'\nrm -f stale.log\nEOF",
		"echo $(( (1 + 2) * 3 ))",
		"bash -c 'cat' <<'EOF'\nrm -rf x\nEOF",
		"((count > 5)) && echo many",
		"for ((i = 0; i < 3; i++)); do echo $i; done",
	]) assert.equal(hasForcedRm(script), false, JSON.stringify(script));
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
