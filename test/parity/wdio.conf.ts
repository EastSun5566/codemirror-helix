import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import type { Options } from "@wdio/types";

let server: ViteDevServer;
/** How many sessions of each browser share the fixtures. */
export const parts = 4;
const browsers = [
  {
    browserName: "chrome",
    "goog:chromeOptions": process.env.CI
      ? {
          args: [
            "--headless",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
          ],
        }
      : {},
  },
  {
    browserName: "firefox",
    "moz:firefoxOptions": process.env.CI ? { args: ["-headless"] } : {},
  },
];

export const config: Options.Testrunner = {
  runner: "local",
  specs: ["./parity.spec.ts"],
  maxInstances: 4,
  capabilities: browsers.flatMap((browser) => Array(parts).fill(browser)),
  baseUrl: "http://127.0.0.1:45185",
  logLevel: "warn",
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: { ui: "bdd", timeout: 60_000 },
  async onPrepare() {
    server = await createServer({
      root: fileURLToPath(new URL(".", import.meta.url)),
      server: { host: "127.0.0.1", port: 45185, strictPort: true, watch: null },
    });
    await server.listen();
  },
  async onComplete() {
    await server?.close();
  },
};
