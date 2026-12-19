import { readFile } from "node:fs/promises";
import { loadHelix } from "codemirror-helix-core/wasm";

const asset = new URL(import.meta.resolve("codemirror-helix-core/helix.wasm"));
await loadHelix({ source: await readFile(asset) });
