#!/usr/bin/env bash
# Verify that `just build` leaves the codetracer-js-recorder CLI on
# node_modules/.bin, resolving to the CLI it just built.
#
# `@codetracer/cli` declares `"bin": {"codetracer-js-recorder": "dist/index.js"}`,
# and `dist/` is produced by the build, never committed. `npm install` runs
# before the build, so on a fresh tree it finds no `dist/index.js` and skips
# the bin link without an error. A built tree with no bin is what CodeTracer's
# scripts/detect-siblings.sh then reports as "CLI not on PATH", and `ct record`
# of a JavaScript program fails.
#
# Wire-up: the last step of `just build` runs this script, so every build
# (CI's included) fails here instead of in a consumer.
#
# Exit codes:
#   0  the bin exists, resolves to packages/cli/dist/index.js, and answers --version
#   1  otherwise (the reason is printed to stderr)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "$REPO_ROOT"

cli="packages/cli/dist/index.js"
bin="node_modules/.bin/codetracer-js-recorder"

die() {
	echo "verify-cli-bin-linked: $*" >&2
	exit 1
}

[ -f "$cli" ] || die "$cli is missing: the CLI was not built"
[ -e "$bin" ] || die "$bin is missing: npm linked no bin for the built CLI"

if [ -L "$bin" ]; then
	# POSIX npm links the bin as a symlink to the package's bin target.
	want="$(cd "$(dirname "$cli")" && pwd -P)/$(basename "$cli")"
	link="$(readlink "$bin")"
	got="$(cd "$(dirname "$bin")" && cd "$(dirname "$link")" && pwd -P)/$(basename "$link")"
	[ "$got" = "$want" ] || die "$bin resolves to $got, not $want"
else
	# Windows npm writes shell, cmd and ps1 shims that name the target.
	grep -q '@codetracer/cli/dist/index.js' "$bin" ||
		die "$bin is not a link or shim for @codetracer/cli/dist/index.js"
fi

version="$("$bin" --version)" || die "$bin --version failed"
case "$version" in
codetracer-js-recorder\ *) ;;
*) die "$bin --version printed '$version'" ;;
esac

echo "verify-cli-bin-linked: $bin -> $cli ($version)"
