#!/usr/bin/env bash
set -euo pipefail

product=ftlnav-console
target=x86_64-unknown-linux-gnu
toolchain=1.100.1
if [[ $# -ne 1 ]]; then
    echo 'Usage: package.sh OUTPUT_DIRECTORY' >&2
    exit 2
fi
output_directory=$1
if [[ $output_directory != /* ]]; then output_directory="$PWD/$output_directory"; fi
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
node_cache=${FTLNAV_NODE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/ftlnav/node}
export PATH="$node_cache/pnpm-11.25.0/node_modules/.bin:$node_cache/v24.13.0-linux-x64/bin:$PATH"
test "$(uname -s)" = Linux && test "$(uname -m)" = x86_64
test "$(rustc "+$toolchain" -vV | sed -n 's/^host: //p')" = "$target"
if [[ -n $(git status --porcelain=v1 --untracked-files=all) ]]; then
    echo 'Package from a clean reviewed Git checkout.' >&2
    exit 1
fi
source_commit=$(git rev-parse --verify HEAD)
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
export SOURCE_DATE_EPOCH LC_ALL=C
bash packaging/build-web.sh
test -s web/dist/index.html
test -s web/dist/.vite/manifest.json

build_jobs=${FTLNAV_BUILD_JOBS:-2}
target_directory=${CARGO_TARGET_DIR:-target}
cargo "+$toolchain" build --locked --release --jobs "$build_jobs" --target "$target" --target-dir "$target_directory" --bin "$product"
test "$(git rev-parse --verify HEAD)" = "$source_commit"
test -z "$(git status --porcelain=v1 --untracked-files=all)"
mkdir -p -- "$output_directory"
stage=$(mktemp -d -- "$output_directory/.ftlnav-package.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
bundle="$product-linux-x86_64-$source_commit"
install -d -m 0755 -- "$stage/$bundle/assets"
install -m 0755 -- "$target_directory/$target/release/$product" "$stage/$bundle/$product"
install -m 0644 -- LICENSE README.md THIRD-PARTY.md "$stage/$bundle/"
install -m 0755 -- packaging/install.py "$stage/$bundle/install.py"
install -m 0644 -- docs/install.md "$stage/$bundle/INSTALL.md"
install -m 0644 -- docs/install.zh-CN.md "$stage/$bundle/INSTALL.zh-CN.md"
install -m 0644 -- web/dist/index.html "$stage/$bundle/"
for asset in web/dist/assets/*; do
    if [[ -f "$asset" ]]; then
        install -m 0644 -- "$asset" "$stage/$bundle/assets/"
    fi
done
install -d -m 0755 -- "$stage/$bundle/third-party-licenses"
framework_commit=$(sed -n 's/^framework_commit=//p' packaging/build-web.sh)
framework_tgz_name=$(sed -n 's/^framework_tgz_name=//p' packaging/build-web.sh)
test -n "$framework_commit"
test -n "$framework_tgz_name"
test -f "web/.framework-cache/$framework_tgz_name"
framework_tarball_sha256=$(sha256sum "web/.framework-cache/$framework_tgz_name" | cut -d' ' -f1)
test -n "$framework_tarball_sha256"
{
    printf 'source_commit=%s\n' "$source_commit"
    printf 'target=%s\n' "$target"
    printf 'toolchain=%s\n' "$toolchain"
    "$stage/$bundle/$product" --version
    printf 'ci_run=%s\n' "${GITHUB_RUN_ID:-local}"
    printf 'ci_attempt=%s\n' "${GITHUB_RUN_ATTEMPT:-local}"
    printf 'cargo_lock_sha256=%s\n' "$(sha256sum Cargo.lock | cut -d' ' -f1)"
    printf 'pnpm_lock_sha256=%s\n' "$(sha256sum web/pnpm-lock.yaml | cut -d' ' -f1)"
    printf 'framework_source=https://github.com/JerrySkywalker/dashboard-collections.git\n'
    printf 'framework_commit=%s\n' "$framework_commit"
    printf 'framework_tarball_name=%s\n' "$framework_tgz_name"
    printf 'framework_tarball_sha256=%s\n' "$framework_tarball_sha256"
    printf 'node_version=%s\n' "$(node --version)"
    printf 'pnpm_version=%s\n' "$(pnpm --version)"
    printf 'rustc=%s\n' "$(rustc "+$toolchain" --version)"
    printf 'cargo=%s\n' "$(cargo "+$toolchain" --version)"
} > "$stage/$bundle/BUILD-INFO.txt"
cargo "+$toolchain" tree --locked --offline --target "$target" --edges normal,build --prefix none --format '{p}|{l}|{r}' | python3 packaging/notices.py "$stage/$bundle" > "$stage/$bundle/THIRD-PARTY-NOTICES.json"
python3 packaging/frontend-notices.py "$stage/$bundle" > "$stage/$bundle/FRONTEND-NOTICES.json"
(
    cd -- "$stage"
    tar --sort=name --format=ustar --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner -cf - "$bundle" | gzip -n > "$bundle.tar.gz"
    sha256sum -- "$bundle.tar.gz" > "$bundle.tar.gz.sha256"
)
mv -- "$stage/$bundle.tar.gz" "$stage/$bundle.tar.gz.sha256" "$output_directory/"
printf '%s/%s.tar.gz\n%s/%s.tar.gz.sha256\n' "$output_directory" "$bundle" "$output_directory" "$bundle"
