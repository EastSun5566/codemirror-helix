# Comparison with native hx

Runs the same keys through native `hx 25.07.1`, CodeMirror 5 and CodeMirror 6, and compares
the text, every selection, the mode and the registers. `main.ts` is the page with both
editors, which also is a playground:

```sh
pnpm --filter helix-parity run dev
```

Open it with `?language=tsx` to try the syntax commands.

The tests need `expect`, Chrome, Firefox and the [build with grammars](../../engine/README.md):

```sh
export HELIX_WASM_SYNTAX=1
pnpm run build:wasm
sh test/parity/build-native.sh
CI=1 pnpm run test:parity
```

`build-native.sh` builds hx from the commit of the engine, once as released and once with a
probe (`native-probe.patch`) that writes its state to a file. `native-hx.exp` sends the keys
to it in a terminal.
