#!/bin/sh
set -eu

cd "$(dirname "$0")"
revision=a05c151bb6e8e9c65ec390b0ae2afe7a5efd619b
if [ ! -d target/upstream ]; then
    mkdir -p target
    checkout=$(mktemp -d target/helix.XXXXXX)
    trap 'rm -rf "$checkout"' EXIT
    git -C "$checkout" init --quiet
    git -C "$checkout" fetch --quiet --depth 1 https://github.com/helix-editor/helix.git "$revision"
    git -C "$checkout" checkout --quiet --detach "$revision"
    git -C "$checkout" apply "$(pwd)/browser-filesystem.patch"
    mv "$checkout" target/upstream
fi

test "$(git -C target/upstream rev-parse HEAD)" = "$revision"
for patch in browser-clock.patch browser-syntax.patch; do
    if git -C target/upstream apply --check "$(pwd)/$patch" 2>/dev/null; then
        git -C target/upstream apply "$(pwd)/$patch"
    else
        git -C target/upstream apply --reverse --check "$(pwd)/$patch"
    fi
done

target=wasm32-unknown-unknown
if [ "${HELIX_WASM_SYNTAX:-}" = json ]; then
    sh ./build-json.sh
    target=wasm32-wasip1
    export CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS="-L native=$(pwd)/target/syntax -l static=helix_syntax"
fi
DISABLED_TS_BUILD=1 cargo build --locked --target "$target" --release "$@"
