#!/usr/bin/env bash
# Fail unless a released CodeTracer that opens this recorder's recordings is
# named in scripts/npm-package.mjs (OPENED_BY_CODETRACER) and is on the
# release page. GITHUB_API_URL names another API than github.com's; GH_TOKEN,
# when set, spares the request the low limit for anonymous ones.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="$(sed -nE 's/^const OPENED_BY_CODETRACER = "([^"]*)";$/\1/p' "$root/scripts/npm-package.mjs")"
if [[ -z "$version" ]]; then
	echo "::error::no released CodeTracer that opens the recordings is named (OPENED_BY_CODETRACER in scripts/npm-package.mjs)"
	exit 1
fi
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo "::error::OPENED_BY_CODETRACER is not of the form 1.2.3"
	exit 1
fi
api="${GITHUB_API_URL:-https://api.github.com}"
auth=()
[[ -z "${GH_TOKEN:-}" ]] || auth=(-H "Authorization: Bearer $GH_TOKEN")
if ! release="$(curl -fsS "${auth[@]}" "$api/repos/metacraft-labs/codetracer/releases/tags/$version")"; then
	echo "::error::CodeTracer $version is not on the release page"
	exit 1
fi
if ! grep -Eq '"draft": *false' <<<"$release" || ! grep -Eq '"prerelease": *false' <<<"$release"; then
	echo "::error::CodeTracer $version is a draft or a pre-release"
	exit 1
fi
echo "CodeTracer $version is released"
