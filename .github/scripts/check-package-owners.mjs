import { execFileSync } from "node:child_process";

const packages = ["codemirror-helix-core", "codemirror-helix-cm5"];
if (process.argv[2]?.startsWith("wasm-v")) {
  packages.push("@eastsun5566/codemirror-helix-cm6");
}

for (const name of packages) {
  try {
    const owners = execFileSync("npm", ["owner", "ls", name], { encoding: "utf8" });
    if (!owners.split(/\r?\n/u).some((line) => line.split(/\s+/u)[0] === "eastsun5566")) {
      throw new Error(`${name} exists but eastsun5566 is not an owner`);
    }
    console.log(`${name}: eastsun5566 ownership confirmed`);
  } catch (error) {
    const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}`;
    if (/E404|not found/i.test(output)) {
      throw new Error(`${name} is unclaimed; complete the manual bootstrap first`);
    }
    throw error;
  }
}
