---
"@cloudflare/think": patch
"@cloudflare/ai-chat": patch
---

The agent's MCP client follows the agent's `tracing` and `storeTools`: no OTLP spans while it traces natively, and no tool payloads its content settings leave out. Needs `agents` 0.39.0 or later. See [Tracing MCP calls](https://github.com/cloudflare/agents/blob/main/docs/agents/mcp-client.md#tracing-mcp-calls).
