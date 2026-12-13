#!/usr/bin/env bash
# Installs or updates mypi: builds a new release, tests it, switches ~/.pi/mypi/current to it and
# applies the managed Pi configuration. Running Pi processes keep the release they loaded.
#
#   ./install.sh               install or update
#   ./install.sh --dry-run     show the configuration changes only
#   ./install.sh --uninstall   restore the configuration mypi changed and unlink ~/.pi/mypi/current
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MYPI_HOME="${MYPI_HOME:-$HOME/.pi/mypi}"
CURRENT="$MYPI_HOME/current"
KEEP_RELEASES=3
KEEP_DAYS=7

say() { printf 'mypi: %s\n' "$*"; }
die() { printf 'mypi: %s\n' "$*" >&2; exit 1; }

# A config script to run: this checkout's (its templates are what an install would apply) when its
# dependencies are installed, else the installed release's. Uninstall prefers the installed one.
config_script() {
	local prefer="$1" checkout="$REPO/scripts/apply-config.mjs" installed="$CURRENT/scripts/apply-config.mjs"
	local have_checkout=""; [ -d "$REPO/node_modules/proper-lockfile" ] && have_checkout=1
	if [ "$prefer" = installed ] && [ -e "$installed" ]; then echo "$installed"
	elif [ -n "$have_checkout" ]; then echo "$checkout"
	elif [ -e "$installed" ]; then echo "$installed"
	else die "nothing installed yet and no node_modules in $REPO (run npm ci there first)"; fi
}

case "${1:-}" in
	--uninstall)
		script="$(config_script installed)"
		node "$script" --mypi "$CURRENT" --uninstall
		rm -f "$CURRENT"
		# Running Pi sessions still load from their release, so releases are left in place.
		say "uninstalled; restart pi sessions to drop the plugins, then delete $MYPI_HOME"
		exit 0 ;;
	--dry-run)
		script="$(config_script checkout)"
		node "$script" --mypi "$CURRENT" --dry-run
		exit 0 ;;
	"") ;;
	*) die "unknown argument $1" ;;
esac

command -v node >/dev/null || die "node is not on PATH"
command -v npm >/dev/null || die "npm is not on PATH"
command -v pi >/dev/null || die "pi is not on PATH (npm install -g @earendil-works/pi-coding-agent)"
node -e '
	const [maj, min] = process.versions.node.split(".").map(Number);
	if (maj < 22 || (maj === 22 && min < 19)) { console.error("mypi: node >= 22.19 required"); process.exit(1); }'
want_pi="$(node -p 'require(process.argv[1]).engines.pi' "$REPO/package.json")"
have_pi="$(pi --version 2>/dev/null | tail -1)"
[ "$have_pi" = "$want_pi" ] || say "warning: pi $have_pi is installed, mypi is tested with $want_pi; the contract test decides"

sha="$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null || echo nogit)"
[ -z "$(git -C "$REPO" status --porcelain 2>/dev/null)" ] || sha="$sha-dirty"
release="$MYPI_HOME/releases/$(date -u +%Y%m%dT%H%M%SZ)-$sha"
mkdir -p "$MYPI_HOME/releases"
say "building $release"
mkdir "$release"
cleanup_failed() { rm -rf "$release"; exit 1; }
trap cleanup_failed ERR INT TERM

# Tracked and unignored files only: no node_modules, no local state.
(cd "$REPO" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf -) | tar -xf - -C "$release"
(cd "$release" && npm ci --no-audit --no-fund --loglevel=error)
(cd "$release" && npx --no-install patch-package --error-on-fail --error-on-warn)
(cd "$release" && npm test --silent)
trap - ERR INT TERM

# The outgoing release's age now counts from when it stopped being current (see pruning below).
[ -e "$CURRENT" ] && touch "$(readlink -f "$CURRENT")"
ln -sfn "$release" "$MYPI_HOME/current.new"
mv -T "$MYPI_HOME/current.new" "$CURRENT"
say "current -> $release"

node "$CURRENT/scripts/apply-config.mjs" --mypi "$CURRENT"

# Keep the newest releases, and any release that stopped being current recently enough that a
# running Pi may still load from it.
active="$(readlink -f "$CURRENT")"
ls -1d "$MYPI_HOME"/releases/*/ 2>/dev/null | sed 's:/$::' | sort -r | tail -n +$((KEEP_RELEASES + 1)) | while read -r old; do
	[ "$old" = "$active" ] && continue
	if [ -n "$(find "$old" -maxdepth 0 -mtime +"$KEEP_DAYS")" ]; then rm -rf "$old"; say "removed old release $old"; fi
done

say "done; new pi sessions load mypi (running ones keep their release)"
