import { readFileSync } from "node:fs";

const tag = process.argv[2];
const core = JSON.parse(
  readFileSync("packages/codemirror-helix-core/package.json", "utf8"),
);
const cm5 = JSON.parse(
  readFileSync("packages/codemirror-helix-cm5/package.json", "utf8"),
);

if (core.version !== cm5.version) {
  throw new Error(`core ${core.version} and cm5 ${cm5.version} must stay synchronized`);
}
const cm6Manifest = "packages/codemirror-helix-cm6/package.json";
if (cm5.exports["./wasm"]) {
  const cm6 = JSON.parse(readFileSync(cm6Manifest, "utf8"));
  if (core.version !== cm6.version || !core.version.includes("-alpha.")) {
    throw new Error("All three WASM packages must have the same alpha version");
  }
  if (tag !== `wasm-v${core.version}`) {
    throw new Error(`tag ${tag} must equal wasm-v${core.version}`);
  }
} else if (tag !== `cm5-v${cm5.version}`) {
  throw new Error(`tag ${tag} must equal cm5-v${cm5.version}`);
}
