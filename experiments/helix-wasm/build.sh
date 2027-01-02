#!/bin/sh
set -eu

cd "$(dirname "$0")"
root=$(pwd)
upstream="$root/target/upstream"
revision=a05c151bb6e8e9c65ec390b0ae2afe7a5efd619b

prepare_upstream() {
    mkdir -p "$root/target"
    checkout=$(mktemp -d "$root/target/helix.XXXXXX")
    trap 'rm -rf "$checkout"' EXIT
    if [ -d "$upstream/.git" ] && git -C "$upstream" cat-file -e "$revision^{commit}" 2>/dev/null; then
        git -c advice.detachedHead=false clone --quiet --no-local "$upstream" "$checkout"
    else
        git -C "$checkout" init --quiet
        git -C "$checkout" fetch --quiet --depth 1 https://github.com/helix-editor/helix.git "$revision"
    fi
    git -C "$checkout" checkout --quiet --detach "$revision"
    for patch in browser-filesystem.patch browser-clock.patch browser-syntax.patch; do
        git -C "$checkout" apply "$root/$patch"
    done
    if [ -d "$upstream" ]; then
        previous=$(mktemp -d "$root/target/previous-helix.XXXXXX")
        mv "$upstream" "$previous/checkout"
    fi
    mv "$checkout" "$upstream"
}

# Apply the patches to a fresh generated checkout when their contents change.
if [ ! -d "$upstream" ] ||
    [ "$(git -C "$upstream" rev-parse HEAD)" != "$revision" ] ||
    ! git -C "$upstream" apply --reverse --check "$root/browser-clock.patch" "$root/browser-syntax.patch" 2>/dev/null; then
    prepare_upstream
fi

target=wasm32-unknown-unknown
case "${HELIX_WASM_SYNTAX:-}" in
    1|json)
        sh ./build-grammars.sh
        target=wasm32-wasip1
        ;;
esac
DISABLED_TS_BUILD=1 cargo build --locked --target "$target" --release "$@"
node licenses.mjs "$target" "target/$target/release/licenses.txt"
