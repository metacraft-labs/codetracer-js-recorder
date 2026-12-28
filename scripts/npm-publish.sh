#!/usr/bin/env bash
# Upload the packages in <dist-dir>, in the order <dist-dir>/order.tsv names them
# (`npm-package.mjs order`: name@version, a tab, the tarball):
#
#   NODE_AUTH_TOKEN=... scripts/npm-publish.sh <dist-dir>
#
# Dependencies first and the recorder last, so that it is never on the registry
# without what it needs. A version the registry already holds with the same
# contents is left alone, so an upload that stopped half-way can be run again:
# npm refuses to publish a version twice. NPM_REGISTRY names another registry than npm's.
set -euo pipefail
dist="${1:?usage: npm-publish.sh <dist-dir>}"
registry="${NPM_REGISTRY:-https://registry.npmjs.org/}"
: "${NODE_AUTH_TOKEN:?is not set: npm needs a token to publish}"

# npm reads the token from the environment; the file holds only its name.
npmrc="$(mktemp)"
trap 'rm -f "$npmrc"' EXIT
# shellcheck disable=SC2016
printf '//%s:_authToken=${NODE_AUTH_TOKEN}\n' "${registry#*://}" >"$npmrc"
export NODE_AUTH_TOKEN NPM_CONFIG_USERCONFIG="$npmrc"

# Every command in the loop reads /dev/null: one that read the loop's own input
# would take the rest of order.tsv, and the upload would end early in silence.
expected="$(grep -c '' "$dist/order.tsv")"
on_registry=0
while IFS=$'\t' read -r package file; do
	tarball="$(cd "$dist" && pwd)/$(basename "$file")" # npm takes a relative x/y.tgz for a GitHub repository
	have="$(npm view "$package" dist.integrity --registry "$registry" 2>/dev/null </dev/null || true)"
	if [[ -n "$have" ]]; then
		want="sha512-$(node -p 'require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(process.argv[1])).digest("base64")' "$tarball" </dev/null)"
		if [[ "$have" != "$want" ]]; then
			echo "npm-publish: $package is published with other contents; raise the version" >&2
			exit 1
		fi
		echo "npm-publish: $package is already published"
		on_registry=$((on_registry + 1))
		continue
	fi
	npm publish "$tarball" --access public --ignore-scripts --registry "$registry" </dev/null
	echo "npm-publish: published $package"
	on_registry=$((on_registry + 1))
done <"$dist/order.tsv"
if [[ "$on_registry" != "$expected" || "$expected" == 0 ]]; then
	echo "npm-publish: $on_registry of $expected packages are on the registry" >&2
	exit 1
fi
echo "npm-publish: all $expected packages are on the registry"
