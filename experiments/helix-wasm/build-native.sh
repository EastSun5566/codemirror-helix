#!/bin/sh
set -eu

cd "$(dirname "$0")"
root=$(pwd)
upstream="$root/target/upstream"
native="$root/target/native"
if [ ! -d "$native" ]; then
    git clone --quiet --shared "$upstream" "$native"
fi

export HELIX_DISABLE_AUTO_GRAMMAR_BUILD=1
export CARGO_PROFILE_DEV_DEBUG=0
revision=$(git -C "$upstream" rev-parse HEAD)
test "$(git -C "$native" rev-parse HEAD)" = "$revision"

# Build the normal binary for the smoke test before adding the read-only probe.
if [ ! -x "$root/target/native-hx" ]; then
    if git -C "$native" apply --reverse --check "$root/native-probe.patch" 2>/dev/null; then
        git -C "$native" apply --reverse "$root/native-probe.patch"
    fi
    cargo +stable build --locked --manifest-path "$native/Cargo.toml" -p helix-term --bin hx
    cp "$native/target/debug/hx" "$root/target/native-hx"
fi
if git -C "$native" apply --check "$root/native-probe.patch" 2>/dev/null; then
    git -C "$native" apply "$root/native-probe.patch"
else
    git -C "$native" apply --reverse --check "$root/native-probe.patch"
fi
cargo +stable build --locked --manifest-path "$native/Cargo.toml" -p helix-term --bin hx

if [ "${HELIX_WASM_SYNTAX:-}" = json ]; then
    grammar="$root/target/syntax/json/src"
    mkdir -p "$native/runtime/grammars"
    cc -O2 -shared -fPIC -I "$grammar" "$grammar/parser.c" -o "$native/runtime/grammars/json.so"
fi
