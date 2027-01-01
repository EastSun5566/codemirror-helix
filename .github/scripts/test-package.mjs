import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const root = resolve(import.meta.dirname, "../..");
const temporary = mkdtempSync(join(tmpdir(), "codemirror-helix-consumer-"));
const packageDirectory = join(temporary, "packages");
const consumerDirectory = join(temporary, "consumer");

mkdirSync(packageDirectory);
cpSync(join(root, "test/consumer"), consumerDirectory, { recursive: true });
for (const workspace of [
  "codemirror-helix-core",
  "codemirror-helix-cm5",
  "codemirror-helix-cm6",
]) {
  execFileSync(
    "npm",
    ["pack", join(root, "packages", workspace), "--pack-destination", packageDirectory],
    { stdio: "inherit" },
  );
}

const tarballs = readdirSync(packageDirectory).map((name) =>
  join(packageDirectory, name),
);
execFileSync(
  "npm",
  [
    "install",
    "--ignore-scripts",
    "--allow-file=all",
    "--allow-directory=all",
    "--allow-remote=all",
    ...tarballs,
    "codemirror@5.65.21",
    "@types/codemirror@5.60.17",
    "typescript@7.0.2",
  ],
  { cwd: consumerDirectory, stdio: "inherit" },
);
execFileSync("npm", ["run", "typecheck"], {
  cwd: consumerDirectory,
  stdio: "inherit",
});

const css = join(consumerDirectory, "node_modules/codemirror-helix-cm5/dist/style.css");
if (!existsSync(css)) {
  throw new Error("Published package is missing the style.css export");
}
if (["1", "json"].includes(process.env.HELIX_WASM_SYNTAX ?? "")) {
  const source = readFileSync(
    join(root, "experiments/helix-wasm/target/wasm32-wasip1/release/helix_wasm_poc.wasm"),
  );
  const packed = readFileSync(
    join(consumerDirectory, "node_modules/codemirror-helix-core/dist/helix.wasm"),
  );
  if (!packed.equals(source)) {
    throw new Error("The tarball does not contain the tested syntax-enabled Helix WASM");
  }
}
execFileSync("node", ["verify-wasm.mjs"], { cwd: consumerDirectory, stdio: "inherit" });
execFileSync(process.execPath, [join(root, "node_modules/vite/bin/vite.js"), "build"], {
  cwd: consumerDirectory,
  stdio: "inherit",
});
if (
  !readdirSync(join(consumerDirectory, "dist", "assets")).some((asset) =>
    asset.endsWith(".wasm"),
  )
) {
  throw new Error("The browser consumer did not emit the Helix WASM asset");
}
console.log("Fresh consumer verified for CM5, CM6, CSS and Helix WASM");
rmSync(temporary, { recursive: true, force: true });
