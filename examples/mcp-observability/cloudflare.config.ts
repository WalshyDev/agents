import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "mcp-observability",
  compatibilityDate: "2026-06-11",
  // The agent reaches the MCP server in this Worker over its public URL, as a
  // remote client would. `global_fetch_strictly_public` lets a Worker fetch
  // its own hostname.
  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
  entrypoint,
  observability: {
    enabled: true,
    traces: { enabled: true }
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/mcp"]
  },
  exports: {
    SupportAgent: exports.durableObject({
      storage: "sqlite"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      SupportAgent: bindings.durableObject({
        worker,
        exportName: "SupportAgent"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      }),
      // Where the agent finds the MCP server: this Worker's /mcp route. Set it
      // to the deployed URL
      // (https://mcp-observability.<subdomain>.workers.dev/mcp) before
      // `pnpm run deploy`.
      SUPPORT_MCP_URL: bindings.text("http://localhost:5173/mcp"),
      // MCP spans from the server and the agent, and the agent's GenAI spans.
      // OTLP has no local simulator: `remote` sends spans from `pnpm start`
      // too.
      OTLP: bindings.otlp({
        dev: {
          remote: true
        }
      })
    }
  }
});
