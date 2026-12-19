#!/bin/sh
set -eu

target=wasm32-unknown-unknown
if [ "${HELIX_WASM_SYNTAX:-}" = json ]; then
    target=wasm32-wasip1
fi
artifact="../../experiments/helix-wasm/target/$target/release/helix_wasm_poc.wasm"
if [ -f "$artifact" ]; then
    cp "$artifact" dist/helix.wasm
    if [ "$target" = wasm32-wasip1 ]; then
        mkdir -p dist/licenses
        cp ../../experiments/helix-wasm/target/syntax/json/LICENSE dist/licenses/tree-sitter-json.txt
    fi
fi
