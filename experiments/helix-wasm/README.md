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
Try `2xJ` to join two lines or `o` to open an indented line below the selection.
Use `C` to copy a selection onto the next line, `K` or `Alt-K` to keep or remove
selections by regex, and `&` to align them.
Use `I` to insert before the first non-whitespace character, or `A` at line end.
In Insert mode, `Enter` follows Helix indentation and comment continuation.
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

## Syntax preview

With Zig and the WASI Rust target installed, the optional build links the JSON,
JavaScript, TypeScript and TSX grammars pinned by `hx 25.07.1`. Both editors
support `Alt-o`, `Alt-i`, `Alt-n`, `Alt-p` and grammar-backed text objects.
CI and the WASM alpha release workflow use this build.

```sh
rustup target add wasm32-wasip1
export HELIX_WASM_SYNTAX=1
npm run build:wasm
sh experiments/helix-wasm/build-native.sh
```

Open the demo with `?language=tsx` to try expanding a JSX expression with
`Alt-o`. In either WASM binding, set `config["editor.language"]` to `json`,
`javascript`, `typescript` or `tsx`. Run the native parity command above with
`HELIX_WASM_SYNTAX=1` to include syntax cases.
