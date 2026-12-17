#!/usr/bin/env bash
set -euo pipefail

# Reviewable, pinned Linux frontend toolchain. All bytes stay in an operator
# chosen cache and never become a running dependency of the installed Console.
node_version=v24.13.0
archive="node-$node_version-linux-x64.tar.xz"
digest=e798599612f4bb71333a3397ab0d095fd62214e115aea45aa858a145fc72d67e
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    echo 'The Console frontend build requires Linux x86_64.' >&2
    exit 2
fi
cache=${FTLNAV_NODE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/ftlnav/node}
mkdir -p -- "$cache"
if [[ ! -f "$cache/$archive" ]]; then
    temp=$(mktemp "$cache/.node.XXXXXXXX")
    trap 'rm -f -- "$temp"' EXIT
    curl --fail --location --proto '=https' --tlsv1.2 --retry 2 --connect-timeout 15 \
        --max-time 180 "https://nodejs.org/dist/$node_version/$archive" --output "$temp"
    printf '%s  %s\n' "$digest" "$temp" | sha256sum --check --strict
    mv -- "$temp" "$cache/$archive"
    trap - EXIT
fi
printf '%s  %s\n' "$digest" "$cache/$archive" | sha256sum --check --strict
node_dir="$cache/$node_version-linux-x64"
if [[ ! -x "$node_dir/bin/node" ]]; then
    stage=$(mktemp -d "$cache/.node-unpack.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    tar -xJf "$cache/$archive" -C "$stage" --strip-components=1
    test "$("$stage/bin/node" --version)" = "$node_version"
    mv -- "$stage" "$node_dir"
    trap - EXIT
fi
test "$("$node_dir/bin/node" --version)" = "$node_version"
export PATH="$node_dir/bin:$PATH"
cd "$root/web"
npm ci --ignore-scripts --no-audit --no-fund
npm run build
