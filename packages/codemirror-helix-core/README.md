# codemirror-helix-core

Editor-independent Helix engine with no DOM or CodeMirror dependency.

```ts
import { createHelixEngine, type HelixEditorAdapter } from "codemirror-helix-core";

const engine = createHelixEngine(adapter satisfies HelixEditorAdapter);
engine.handleKey("w");
```

Adapters provide document, selection, edit, clipboard, history, scrolling, and
optional syntax capabilities.

The WASM preview exposes `loadHelix()` from `codemirror-helix-core/wasm`. The
returned runtime can be shared by multiple CM5 and CM6 editors.

The `.wasm` contains MPL-2.0 code from [Helix 25.07.1](https://github.com/helix-editor/helix/tree/a05c151bb6e8e9c65ec390b0ae2afe7a5efd619b).
The [build scripts, Rust source, patches and dependency lockfile](https://github.com/EastSun5566/codemirror-helix/tree/master/experiments/helix-wasm)
are also available under MPL-2.0. For a particular npm release, use the matching
`wasm-v<version>` Git tag. The licences of the Rust crates
and Tree-sitter grammars that it contains are in `dist/licenses`.
