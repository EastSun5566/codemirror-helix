# Helix WASM preview

CM5 and CM6 share one WebAssembly module, with a separate Helix session for each
editor. The build uses Helix `25.07.1` (`a05c151b`). Its patches supply
browser-compatible filesystem stubs and a monotonic clock for native Helix
history. The Rust source includes adaptations of upstream commands under MPL-2.0.
The WASM lockfile retains the native Helix versions of the editing dependencies,
including the regex and Unicode segmentation libraries.

```sh
npm ci
rustup target add wasm32-unknown-unknown
npm run build:wasm
npx --no-install vite experiments/helix-wasm
```

Try `2wd`, `wdp`, or `wdu` in either editor. The preview includes the motions,
selection, edits, history, search and text objects covered by the parity suite.
Syntax selection requires a Helix Tree-sitter grammar. The default build has no
bundled grammar. Browser input, themes, UI and clipboard access use CodeMirror
and browser APIs.

## Compare with native hx

Install `expect`, Chrome, and Firefox. Build native Helix from the same pinned
commit. The test-only probe reads all selections, mode and register values after
real keys are sent over a PTY. The smoke test also drives an unmodified binary.

```sh
sh experiments/helix-wasm/build-native.sh
WASM_DIR="$PWD/experiments/helix-wasm"
CI=1 \
  HELIX_RUNTIME="$WASM_DIR/target/native/runtime" \
  HELIX_PARITY_HX="$WASM_DIR/target/native/target/debug/hx" \
  HELIX_SMOKE_HX="$WASM_DIR/target/native-hx" \
  npm run test:wasm
```

With `hx 25.07.1` on PATH, `npm run test:wasm` can also run using observable
terminal results. The native probe adds exact range, primary index and register
comparison.

## JSON syntax preview

With Zig and the WASI Rust target installed, the optional build links the same
[JSON grammar revision](https://github.com/tree-sitter/tree-sitter-json/tree/73076754005a460947cafe8e03a8cf5fa4fa2938)
used by `hx 25.07.1`. Both editors run Helix's native syntax selection commands
for JSON, including `Alt-o`, `Alt-i`, `Alt-n` and `Alt-p`.

```sh
rustup target add wasm32-wasip1
export HELIX_WASM_SYNTAX=json
npm run build:wasm
sh experiments/helix-wasm/build-native.sh
```

Open the demo with `?language=json`, or pass `config: { "editor.language": "json" }`
to either WASM binding. Use the native parity command above with
`HELIX_WASM_SYNTAX=json` to include JSON cases. The grammar is MIT-licensed.
