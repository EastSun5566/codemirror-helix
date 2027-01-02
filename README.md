# CodeMirror Helix

[![codemirror-helix on npm](https://img.shields.io/npm/v/codemirror-helix?label=codemirror-helix)](https://www.npmjs.com/package/codemirror-helix)
[![codemirror-helix-cm5 on npm](https://img.shields.io/npm/v/codemirror-helix-cm5?label=codemirror-helix-cm5)](https://www.npmjs.com/package/codemirror-helix-cm5)

Helix-style editing for CodeMirror 6 and CodeMirror 5, with a Helix Rust/WASM preview.

This repository is a fork of Roberto Vidal's original
[`codemirror-helix`](https://gitlab.com/_rvidal/codemirror-helix).

## Installation

CodeMirror 6:

```sh
npm install codemirror-helix
```

CodeMirror 5:

```sh
npm install codemirror@5 codemirror-helix-cm5
```

## Packages

- [`codemirror-helix`](./packages/codemirror-helix): CodeMirror 6 package, published upstream.
- [`codemirror-helix-core`](./packages/codemirror-helix-core): editor-independent
  shared engine.
- [`codemirror-helix-cm5`](./packages/codemirror-helix-cm5): CodeMirror 5 adapter.

## Development

```sh
pnpm install
pnpm run lint
pnpm run build
pnpm test
```

Run `pnpm run demo` for CM6 or `pnpm run demo:cm5` for CM5.

See the [WASM preview](./experiments/helix-wasm) for local setup and parity tests
against native Helix.

## Acknowledgements

The shared-core and CM5 adapter structure was inspired by
[`codemirror-kakoune`](https://github.com/Yukaii/codemirror-kakoune) by Yukaii.

## License

[MPL-2.0](./LICENSE), as the original project by Roberto Vidal and [Helix](https://github.com/helix-editor/helix),
whose code the WASM engine contains. Contributions must follow the
[contribution guide](./etc/CONTRIBUTING.md).
