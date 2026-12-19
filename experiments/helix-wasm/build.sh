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
if git -C target/upstream apply --check "$(pwd)/browser-clock.patch" 2>/dev/null; then
    git -C target/upstream apply "$(pwd)/browser-clock.patch"
else
    git -C target/upstream apply --reverse --check "$(pwd)/browser-clock.patch"
fi

DISABLED_TS_BUILD=1 cargo build --locked --target wasm32-unknown-unknown --release "$@"
