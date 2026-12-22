---
"agents": minor
---

MCP servers and the MCP client record OpenTelemetry MCP spans through the `OTLP` binding, with tool arguments and results recorded by default (set `mcpTracing` to record less or nothing), and `handler.fetch(request, env, ctx)` now reads auth and flushes spans through `ctx`. See [MCP tracing](https://github.com/cloudflare/agents/blob/main/docs/agents/observability.md#mcp-tracing).
