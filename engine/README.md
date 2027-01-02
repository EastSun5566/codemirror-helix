# Helix engine

The Rust crate behind `helix.wasm`. It builds on `helix-core` of Helix `25.07.1`
(`a05c151b`), and includes adaptations of upstream commands under MPL-2.0. Each editor has a
session of its own in one shared WASM module.

- `src/`: the sessions, keys and commands
- `browser-*.patch`, `browser-shims/`: what Helix needs to run without files, a system clock
  and dynamic libraries
- `build.sh`: fetches and patches Helix into `target/`, then builds the WASM. The lockfile
  keeps the versions of native Helix, also for regexes and Unicode.

```sh
rustup target add wasm32-unknown-unknown
pnpm run build:wasm
```

The release also includes Tree-sitter grammars, which need the WASI target and
[Zig](https://ziglang.org) 0.17.1:

```sh
rustup target add wasm32-wasip1
export HELIX_WASM_SYNTAX=1
pnpm run build:wasm
```

`packages/codemirror-helix-core` copies the result into its `dist`. Its
[README](../packages/codemirror-helix-core/README.md) describes the behavior, and
[`test/parity`](../test/parity) compares it with native hx.
