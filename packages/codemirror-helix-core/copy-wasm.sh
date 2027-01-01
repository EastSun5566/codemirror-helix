#!/bin/sh
set -eu

target=wasm32-unknown-unknown
case "${HELIX_WASM_SYNTAX:-}" in
    1|json) target=wasm32-wasip1 ;;
esac
release="../../experiments/helix-wasm/target/$target/release"
if [ -f "$release/helix_wasm_poc.wasm" ]; then
    cp "$release/helix_wasm_poc.wasm" dist/helix.wasm
    mkdir -p dist/licenses
    cp "$release/licenses.txt" dist/licenses/rust.txt
    if [ "$target" = wasm32-wasip1 ]; then
        for name in json javascript typescript; do
            cp "../../experiments/helix-wasm/target/syntax/$name/LICENSE" "dist/licenses/tree-sitter-$name.txt"
        done
    fi
fi
