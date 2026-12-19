#!/bin/sh
set -eu

artifact=../../experiments/helix-wasm/target/wasm32-unknown-unknown/release/helix_wasm_poc.wasm
if [ -f "$artifact" ]; then
    cp "$artifact" dist/helix.wasm
fi
