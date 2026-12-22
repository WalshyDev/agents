---
"agents": minor
---

Add `traceMcpAuth()`, which records the requests an OAuth layer refuses before the MCP handler sees them as `auth_failed` MCP spans. See [MCP tracing](https://github.com/cloudflare/agents/blob/main/docs/agents/mcp-servers.md#requests-refused-before-the-server).
