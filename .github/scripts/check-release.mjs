import { readFileSync } from "node:fs";

const tag = process.argv[2];
const [core, ...others] = ["core", "cm5", "cm6"].map((name) =>
  JSON.parse(readFileSync(`packages/codemirror-helix-${name}/package.json`, "utf8")),
);

for (const { name, version } of others) {
  if (version !== core.version) {
    throw new Error(`${name} ${version} must have the version of core, ${core.version}`);
  }
}
if (!core.version.includes("-alpha.")) {
  throw new Error(`${core.version} must be an alpha version`);
}
if (tag !== `wasm-v${core.version}`) {
  throw new Error(`tag ${tag} must equal wasm-v${core.version}`);
}
