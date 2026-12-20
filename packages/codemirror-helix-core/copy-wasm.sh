#!/bin/sh
set -eu

target=wasm32-unknown-unknown
case "${HELIX_WASM_SYNTAX:-}" in
    1|json) target=wasm32-wasip1 ;;
esac
artifact="../../experiments/helix-wasm/target/$target/release/helix_wasm_poc.wasm"
if [ -f "$artifact" ]; then
    cp "$artifact" dist/helix.wasm
    if [ "$target" = wasm32-wasip1 ]; then
        mkdir -p dist/licenses
        for name in json javascript typescript; do
            cp "../../experiments/helix-wasm/target/syntax/$name/LICENSE" "dist/licenses/tree-sitter-$name.txt"
        done
    fi
fi
