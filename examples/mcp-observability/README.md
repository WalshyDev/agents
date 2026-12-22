# MCP Observability

A support MCP server and an agent that answers with its tools, in one Worker, traced end to end. Both send OpenTelemetry spans through the `otlp` binding, so one trace shows the agent's turn, the model choosing a tool, the MCP call, and the server handling it. Uses Workers AI, so no API keys are needed.

## How to run

```bash
npm install && npm start
```

Ask the agent a question, for example "Checkout is down on the storefront. Open an urgent ticket.", then open its trace in Workers Observability in the Cloudflare dashboard.

Turn on the `agents` dataset in [Observability settings](https://dash.cloudflare.com?to=/:account/observability/settings) first. The `otlp` binding has no local simulator. `dev: { remote: true }` on the binding in `cloudflare.config.ts` sends spans from local development to your account, so log in with `npx cf auth login` first.

The agent connects to the MCP server at `SUPPORT_MCP_URL` (in `cloudflare.config.ts`), which points at this Worker's `/mcp` route on the Vite dev server. Before deploying, set it to the deployed URL, such as `https://mcp-observability.<your-subdomain>.workers.dev/mcp`.

**Tool arguments and results are recorded.** That is the default for MCP tracing; pass `mcpTracing: { storeArguments: false, storeResults: false }`, or a `redact` function in `mcpTracing`, to `createMcpHandler` to record less.

## What this demonstrates

### The server: one span per request

`createMcpHandler` records an MCP SERVER span for each request when the Worker has an `otlp` binding named `OTLP`. Nothing else is needed:

```typescript
import { createMcpHandler } from "agents/mcp/server";

const mcp = createMcpHandler(createSupportServer);
```

Each span is named for the method and tool (`tools/call create_ticket`) and records the client's name and version, the protocol version, the outcome (`success`, `tool_error`, `invalid_request`, `auth_failed`, `cancelled` or `server_error`), the response size, and the tool's arguments and result. `create_ticket` fails now and then, and refuses unknown projects, so the traces show tool errors next to successes.

To leave out payloads, pass `mcpTracing: { storeArguments: false, storeResults: false }`.

### The agent: MCP calls inside the agent's trace

`SupportAgent` traces its turns with `tracing`, and its MCP client uses the same tracing:

```typescript
export class SupportAgent extends AIChatAgent<Env> {
  tracing = { exporter: this.env.OTLP };

  async onChatMessage() {
    const { streamText } = wrapAISDK(ai, { tracing: this.tracing });
    return streamText({
      model,
      messages,
      tools: this.mcp.getAITools()
    }).toUIMessageStreamResponse();
  }
}
```

Each tool call's `execute_tool` span gets the MCP attributes, and the client sends its context as `traceparent` in `_meta`, so the server's span nests under the tool call.

## Notes

- The agent connects to the server over this Worker's public URL, as a remote client would. `global_fetch_strictly_public` in `cloudflare.config.ts` lets a Worker fetch its own hostname, with two costs to know about:
  - It applies to every `fetch()` the Worker makes: all of them go over the public internet, as from any other client.
  - Each MCP call leaves the Worker and comes back through Cloudflare's edge as a separate request, which counts as a request to this Worker.

  In a real deployment, run the MCP server as its own Worker, or use an RPC transport, and drop the flag.

- Tickets are kept in memory, per isolate.

## Related

- [MCP tracing](https://github.com/cloudflare/agents/blob/main/docs/agents/observability.md#mcp-tracing)
- [`examples/mcp-rpc-transport`](../mcp-rpc-transport): an agent calling an `McpAgent` over RPC
