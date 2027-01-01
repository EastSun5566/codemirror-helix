// Collects the licences of everything that Cargo links into helix.wasm.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [target, output] = process.argv.slice(2);
const run = (command, ...args) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 2 ** 28 });
const { packages, resolve } = JSON.parse(
  run(
    "cargo",
    "metadata",
    "--locked",
    "--format-version",
    "1",
    "--filter-platform",
    target,
  ),
);
const byId = new Map(packages.map((crate) => [crate.id, crate]));
const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
const isMacro = (id) =>
  byId.get(id).targets.some(({ kind }) => kind.includes("proc-macro"));

const linked = new Set([resolve.root]);
for (const id of linked) {
  for (const { pkg, dep_kinds } of nodes.get(id).deps) {
    if (dep_kinds.some(({ kind }) => kind === null) && !isMacro(pkg)) {
      linked.add(pkg);
    }
  }
}

const isLicence = (name) =>
  /^(licen[cs]e|copying|copyright|notice|unlicense)/iu.test(name);
const licences = (directory) =>
  existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && isLicence(entry.name))
        .map((entry) => readFileSync(join(directory, entry.name), "utf8").trim())
    : [];

/** Each text with what it covers, because many crates share the same one. */
const covered = new Map();
for (const id of linked) {
  const { name, version, license, manifest_path, source } = byId.get(id);
  // The crates without a source are Helix and this project, under MPL-2.0 like this package.
  if (source === null) {
    continue;
  }
  const label = `${name} ${version} (${license})`;
  const directory = dirname(manifest_path);
  const texts = [
    ...licences(directory),
    ...licences(join(directory, "vendor")),
    ...licences(join(directory, "vendor/src/unicode")),
  ];
  if (texts.length === 0) {
    throw new Error(`${label} does not include the text of its licence`);
  }
  for (const text of new Set(texts)) {
    covered.set(text, [...(covered.get(text) ?? []), label]);
  }
}
const rust = run("rustc", "--version").trim();
const sections = [...covered].map(
  ([text, labels]) => `${labels.sort().join("\n")}\n\n${text}`,
);
writeFileSync(
  output,
  `helix.wasm contains the following software, and the standard library of ${rust}
(MIT OR Apache-2.0, https://github.com/rust-lang/rust). Helix itself is under MPL-2.0.

${sections.map((section) => `${"=".repeat(80)}\n${section}\n`).join("\n")}`,
);
