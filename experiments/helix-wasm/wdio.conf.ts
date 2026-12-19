import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { config as browsers } from "../../packages/codemirror-helix-cm5/wdio.conf.ts";

let server: ViteDevServer;
export const config = {
  ...browsers,
  specs: ["./parity.spec.ts"],
  baseUrl: "http://127.0.0.1:45185",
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
