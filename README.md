# CodeMirror Helix

[![codemirror-helix-cm5 on npm](https://img.shields.io/npm/v/codemirror-helix-cm5?label=codemirror-helix-cm5)](https://www.npmjs.com/package/codemirror-helix-cm5)

[Helix](https://helix-editor.com) editing for CodeMirror 6 and CodeMirror 5. The engine is the
Rust code of Helix itself as WebAssembly, and tests compare it with native hx.

This repository is a fork of Roberto Vidal's original
[`codemirror-helix`](https://gitlab.com/_rvidal/codemirror-helix), which is
[`codemirror-helix`](https://www.npmjs.com/package/codemirror-helix) on npm.

## Packages

- [`@eastsun5566/codemirror-helix-cm6`](./packages/codemirror-helix-cm6): for CodeMirror 6
- [`codemirror-helix-cm5`](./packages/codemirror-helix-cm5): for CodeMirror 5
- [`codemirror-helix-core`](./packages/codemirror-helix-core): what both share, with the WASM

## Structure

```
engine/     Rust: the Helix engine, built into helix.wasm
packages/   TypeScript: what npm publishes (core, cm5, cm6)
demo/       one page with both editors
test/       the comparison with native hx, and a test of the npm packages
```

A key goes from CodeMirror to its package, through `core` to a session in `engine`, which
answers with the edits and selections that the package applies to the editor.

## Development

```sh
pnpm install
pnpm run build:wasm # needs Rust, see engine/README.md
pnpm run lint
pnpm run build
pnpm test # the engine
pnpm run test:parity # both editors against native hx, see test/parity/README.md
```

`pnpm run demo` opens both editors side by side, with the state of the engine. The
[deployed demo](https://eastsun5566.github.io/codemirror-helix/) is the same page.

## Acknowledgements

The shared-core and CM5 adapter structure was inspired by
[`codemirror-kakoune`](https://github.com/Yukaii/codemirror-kakoune) by Yukaii.

## License

[MPL-2.0](./LICENSE), as the original project by Roberto Vidal and [Helix](https://github.com/helix-editor/helix),
whose code the WASM engine contains. Contributions must follow the
[contribution guide](./etc/CONTRIBUTING.md).
