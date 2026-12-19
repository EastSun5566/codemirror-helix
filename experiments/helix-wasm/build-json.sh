#!/bin/sh
set -eu

cd "$(dirname "$0")"
syntax="$(pwd)/target/syntax"
revision=73076754005a460947cafe8e03a8cf5fa4fa2938
if [ ! -d "$syntax/json" ]; then
    mkdir -p "$syntax"
    checkout=$(mktemp -d "$syntax/grammar.XXXXXX")
    trap 'rm -rf "$checkout"' EXIT
    git -C "$checkout" init --quiet
    git -C "$checkout" fetch --quiet --depth 1 https://github.com/tree-sitter/tree-sitter-json.git "$revision"
    git -C "$checkout" checkout --quiet --detach "$revision"
    mv "$checkout" "$syntax/json"
fi
test "$(git -C "$syntax/json" rev-parse HEAD)" = "$revision"

vendor=$(
    cargo metadata --locked --filter-platform wasm32-wasip1 --format-version 1 |
        node -e 'const data = JSON.parse(require("node:fs").readFileSync(0, "utf8")); const binding = data.packages.find(({name}) => name === "tree-house-bindings"); if (binding?.version !== "0.2.1") process.exit(1); process.stdout.write(require("node:path").dirname(binding.manifest_path) + "/vendor");'
)
export ZIG_GLOBAL_CACHE_DIR="$syntax/zig-global" ZIG_LOCAL_CACHE_DIR="$syntax/zig-local"
zig cc -target wasm32-wasi -w -O2 -I "$vendor/src" -I "$vendor/include" \
    -D_POSIX_C_SOURCE=200112L -D_DEFAULT_SOURCE \
    -Dts_query_cursor_set_byte_range=helix_ts_query_cursor_set_byte_range \
    -c "$vendor/src/lib.c" -o "$syntax/tree-sitter.o"
zig cc -target wasm32-wasi -w -O2 -I "$syntax/json/src" \
    -c "$syntax/json/src/parser.c" -o "$syntax/json.o"
zig cc -target wasm32-wasi -O2 -c tree-sitter-abi.c -o "$syntax/abi.o"
zig ar crs "$syntax/libhelix_syntax.a" "$syntax/tree-sitter.o" "$syntax/json.o" "$syntax/abi.o"
