#!/bin/sh
set -eu

cd "$(dirname "$0")"
syntax="$(pwd)/target/syntax"
mkdir -p "$syntax"

fetch_grammar() {
    name=$1
    revision=$2
    if [ ! -d "$syntax/$name" ]; then
        checkout=$(mktemp -d "$syntax/grammar.XXXXXX")
        git -C "$checkout" init --quiet
        git -C "$checkout" fetch --quiet --depth 1 "https://github.com/tree-sitter/tree-sitter-$name.git" "$revision"
        git -C "$checkout" checkout --quiet --detach "$revision"
        mv "$checkout" "$syntax/$name"
    fi
    test "$(git -C "$syntax/$name" rev-parse HEAD)" = "$revision"
}

# These revisions are from the pinned Helix languages.toml.
fetch_grammar json 73076754005a460947cafe8e03a8cf5fa4fa2938
fetch_grammar javascript f772967f7b7bc7c28f845be2420a38472b16a8ee
fetch_grammar typescript b1bf4825d9eaa0f3bdeb1e52f099533328acfbdf

grammar_source() {
    case "$1" in
        typescript|tsx) printf '%s/typescript/%s/src\n' "$syntax" "$1" ;;
        *) printf '%s/%s/src\n' "$syntax" "$1" ;;
    esac
}

if [ "${1:-}" = native ]; then
    output="$2"
    mkdir -p "$output"
    for name in json javascript typescript tsx; do
        src=$(grammar_source "$name")
        set -- "$src/parser.c"
        if [ -f "$src/scanner.c" ]; then
            set -- "$@" "$src/scanner.c"
        fi
        cc -O2 -shared -fPIC -I "$src" "$@" -o "$output/$name.so"
    done
    exit
fi

vendor=$(
    cargo metadata --locked --filter-platform wasm32-wasip1 --format-version 1 |
        node -e 'const data = JSON.parse(require("node:fs").readFileSync(0, "utf8")); const binding = data.packages.find(({name}) => name === "tree-house-bindings"); if (binding?.version !== "0.2.1") process.exit(1); process.stdout.write(require("node:path").dirname(binding.manifest_path) + "/vendor");'
)
export ZIG_GLOBAL_CACHE_DIR="$syntax/zig-global" ZIG_LOCAL_CACHE_DIR="$syntax/zig-local"
zig cc -target wasm32-wasi -w -O2 -I "$vendor/src" -I "$vendor/include" \
    -D_POSIX_C_SOURCE=200112L -D_DEFAULT_SOURCE \
    -Dts_query_cursor_set_byte_range=helix_ts_query_cursor_set_byte_range \
    -c "$vendor/src/lib.c" -o "$syntax/tree-sitter.o"
zig cc -target wasm32-wasi -O2 -c tree-sitter-abi.c -o "$syntax/abi.o"
set -- "$syntax/tree-sitter.o" "$syntax/abi.o"
for name in json javascript typescript tsx; do
    src=$(grammar_source "$name")
    for file in parser scanner; do
        if [ -f "$src/$file.c" ]; then
            object="$syntax/$name-$file.o"
            zig cc -target wasm32-wasi -w -O2 -I "$src" -c "$src/$file.c" -o "$object"
            set -- "$@" "$object"
        fi
    done
done
archive="$syntax/helix_syntax.$$.a"
trap 'rm -f "$archive"' EXIT
zig ar crs "$archive" "$@"
if ! cmp -s "$archive" "$syntax/libhelix_syntax.a"; then
    mv "$archive" "$syntax/libhelix_syntax.a"
fi
