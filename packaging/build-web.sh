#!/usr/bin/env bash
set -euo pipefail

# Reviewable, pinned Linux frontend toolchain and public MIT framework build.
# All build bytes stay in an operator-chosen cache and never become a runtime
# dependency of the installed single-binary Console.
node_version=v24.13.0
node_archive="node-$node_version-linux-x64.tar.xz"
node_digest=e798599612f4bb71333a3397ab0d095fd62214e115aea45aa858a145fc72d67e

pnpm_version=11.25.0

framework_repo=https://github.com/JerrySkywalker/dashboard-collections.git
framework_commit=f1a818a7fb8fe4efb0ccaa76efc1372734940e7d
framework_lock_sha=973922f0fc687f268ae5adc04cc1897a8df9f608ba44d58c1e679c451f59f6ce
framework_tgz_name=dashboard-collections-framework-0.5.0-rc.10.tgz
framework_tgz_bytes=371955
framework_tgz_sha=28bfbdad9854931edde11ef1d161cbd21c3097cd958917e763c0ed9b66aa09c5

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
    echo 'The Console frontend build requires Linux x86_64.' >&2
    exit 2
fi

cache=${FTLNAV_NODE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/ftlnav/node}
mkdir -p -- "$cache"

if [[ ! -f "$cache/$node_archive" ]]; then
    temp=$(mktemp "$cache/.node.XXXXXXXX")
    trap 'rm -f -- "$temp"' EXIT
    curl --fail --location --proto '=https' --tlsv1.2 --retry 2 --connect-timeout 15 \
        --max-time 180 "https://nodejs.org/dist/$node_version/$node_archive" --output "$temp"
    printf '%s  %s\n' "$node_digest" "$temp" | sha256sum --check --strict
    mv -- "$temp" "$cache/$node_archive"
    trap - EXIT
fi
printf '%s  %s\n' "$node_digest" "$cache/$node_archive" | sha256sum --check --strict

node_dir="$cache/$node_version-linux-x64"
if [[ ! -x "$node_dir/bin/node" ]]; then
    stage=$(mktemp -d "$cache/.node-unpack.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    tar -xJf "$cache/$node_archive" -C "$stage" --strip-components=1
    test "$("$stage/bin/node" --version)" = "$node_version"
    mv -- "$stage" "$node_dir"
    trap - EXIT
fi
test "$("$node_dir/bin/node" --version)" = "$node_version"
export PATH="$node_dir/bin:$PATH"

pnpm_dir="$cache/pnpm-$pnpm_version"
if [[ ! -x "$pnpm_dir/node_modules/.bin/pnpm" ]]; then
    stage=$(mktemp -d "$cache/.pnpm.XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    npm --prefix "$stage" install --no-save --ignore-scripts --no-audit --no-fund "pnpm@$pnpm_version"
    test "$("$stage/node_modules/.bin/pnpm" --version)" = "$pnpm_version"
    mv -- "$stage" "$pnpm_dir"
    trap - EXIT
fi
export PATH="$pnpm_dir/node_modules/.bin:$PATH"
test "$(pnpm --version)" = "$pnpm_version"

fw_cache="$cache/framework"
mkdir -p -- "$fw_cache"
fw_cached_tgz="$fw_cache/$framework_tgz_name"

if [[ ! -f "$fw_cached_tgz" ]]; then
    fw_stage=$(mktemp -d "$cache/.framework-build.XXXXXXXX")
    trap 'rm -rf -- "$fw_stage"' EXIT
    git init -q "$fw_stage/src"
    git -C "$fw_stage/src" -c credential.helper= -c core.hooksPath=/dev/null \
        fetch --no-tags --depth=1 "$framework_repo" "$framework_commit"
    test "$(git -C "$fw_stage/src" rev-parse 'FETCH_HEAD^{commit}')" = "$framework_commit"
    git -C "$fw_stage/src" -c core.hooksPath=/dev/null checkout --detach -q FETCH_HEAD
    printf '%s  %s\n' "$framework_lock_sha" "$fw_stage/src/pnpm-lock.yaml" | sha256sum --check --strict
    (
        cd "$fw_stage/src"
        pnpm install --frozen-lockfile --ignore-scripts
        pnpm run candidate
    )
    built_tgz="$fw_stage/src/$framework_tgz_name"
    test -f "$built_tgz"
    actual_bytes=$(wc -c < "$built_tgz" | tr -d ' ')
    test "$actual_bytes" = "$framework_tgz_bytes"
    printf '%s  %s\n' "$framework_tgz_sha" "$built_tgz" | sha256sum --check --strict
    mv -- "$built_tgz" "$fw_cached_tgz"
    trap - EXIT
fi
printf '%s  %s\n' "$framework_tgz_sha" "$fw_cached_tgz" | sha256sum --check --strict

mkdir -p -- "$root/web/.framework-cache"
cp -- "$fw_cached_tgz" "$root/web/.framework-cache/$framework_tgz_name"

cd "$root/web"
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
