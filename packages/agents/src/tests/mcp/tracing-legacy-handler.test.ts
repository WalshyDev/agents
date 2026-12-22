import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createLegacyMcpHandler,
  WorkerTransport,
  type TransportState
} from "../../mcp";
import { memoryExporter } from "../../observability/otlp/otlp";

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers
    },
    body: JSON.stringify(body)
  });
}

const releases: (() => void)[] = [];

function legacyServer() {
  const server = new McpServer({ name: "legacy", version: "0.3.0" });
  server.registerTool(
    "lookup",
    { inputSchema: { id: z.string() } },
    async ({ id }) => ({ content: [{ type: "text", text: `ticket ${id}` }] })
  );
  server.registerTool("hang", { inputSchema: {} }, async () => {
    await new Promise<void>((resolve) => releases.push(resolve));
    return { content: [{ type: "text", text: "released" }] };
  });
  return server;
}

/** A sessionful handler past initialize, and its spans. */
async function session(id: string) {
  const spans = memoryExporter();
  const transport = new WorkerTransport({ sessionIdGenerator: () => id });
  const handler = createLegacyMcpHandler(legacyServer(), {
    transport,
    mcpTracing: { tracing: { exporter: spans } }
  });
  await serve(handler, post(INITIALIZE));

  const headers = {
    "mcp-session-id": id,
    "mcp-protocol-version": "2025-06-18"
  };
  return { spans, transport, handler, headers };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const named = (spans: ReturnType<typeof memoryExporter>, name: string) =>
  spans.spans().filter((span) => span.name === name);

async function serve(
  handler: ReturnType<typeof createLegacyMcpHandler>,
  request: Request
) {
  const ctx = createExecutionContext();
  const response = await handler(request, env, ctx);
  await response.text();
  await waitOnExecutionContext(ctx);
  return response;
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "chatgpt", version: "5.0" }
  }
};

const CALL = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "lookup", arguments: { id: "42" } }
};

describe("createLegacyMcpHandler tracing", () => {
  it("records SERVER spans with the session and the negotiated version", async () => {
    const spans = memoryExporter();
    const transport = new WorkerTransport({
      sessionIdGenerator: () => "session-1"
    });
    const handler = createLegacyMcpHandler(legacyServer(), {
      transport,
      mcpTracing: { tracing: { exporter: spans } }
    });

    await serve(handler, post(INITIALIZE));
    await serve(
      handler,
      post(CALL, {
        "mcp-session-id": "session-1",
        "mcp-protocol-version": "2025-06-18"
      })
    );

    const [initialize, call] = spans.spans();
    expect(initialize.name).toBe("initialize");
    expect(call.name).toBe("tools/call lookup");
    expect(call.attributes).toMatchObject({
      "mcp.session.id": "session-1",
      "mcp.protocol.version": "2025-06-18",
      "cloudflare.mcp.client.name": "chatgpt",
      "cloudflare.mcp.server.name": "legacy",
      "cloudflare.mcp.outcome": "success",
      "gen_ai.tool.name": "lookup"
    });
  });

  it("observes a restored initialize without recording it", async () => {
    const spans = memoryExporter();
    const state: TransportState = {
      sessionId: "session-2",
      initialized: true,
      initializeParams: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "cursor", version: "3.0" }
      }
    };
    const transport = new WorkerTransport({
      sessionIdGenerator: () => "session-2",
      storage: { get: () => state, set: () => {} }
    });
    const handler = createLegacyMcpHandler(legacyServer(), {
      transport,
      mcpTracing: { tracing: { exporter: spans } }
    });

    await serve(
      handler,
      post(CALL, {
        "mcp-session-id": "session-2",
        "mcp-protocol-version": "2025-06-18"
      })
    );

    const exported = spans.spans();
    expect(exported.map((span) => span.name)).toEqual(["tools/call lookup"]);
    expect(exported[0].attributes["cloudflare.mcp.client.name"]).toBe("cursor");
  });

  it("records each request of a JSON-RPC batch", async () => {
    const { spans, handler, headers } = await session("session-batch");

    await serve(
      handler,
      post(
        [
          {
            ...CALL,
            id: 10,
            params: { name: "lookup", arguments: { id: "1" } }
          },
          {
            ...CALL,
            id: 11,
            params: { name: "lookup", arguments: { id: "2" } }
          }
        ],
        headers
      )
    );

    const calls = named(spans, "tools/call lookup");
    expect(calls.map((span) => span.attributes["jsonrpc.request.id"])).toEqual([
      "10",
      "11"
    ]);
    expect(String(calls[1].attributes["gen_ai.tool.call.result"])).toContain(
      "ticket 2"
    );
  });

  it("keeps concurrent requests on one transport apart", async () => {
    const { spans, handler, headers } = await session("session-concurrent");
    const ctx = createExecutionContext();

    const first = await handler(
      post(
        { ...CALL, id: 20, params: { name: "hang", arguments: {} } },
        headers
      ),
      env,
      ctx
    );
    const second = await handler(
      post(
        { ...CALL, id: 21, params: { name: "lookup", arguments: { id: "9" } } },
        headers
      ),
      env,
      ctx
    );
    await second.text();
    releases.splice(0).forEach((release) => release());
    await first.text();
    await waitOnExecutionContext(ctx);

    const [hang] = named(spans, "tools/call hang");
    const [lookup] = named(spans, "tools/call lookup");
    expect(hang.attributes["jsonrpc.request.id"]).toBe("20");
    expect(lookup.attributes["jsonrpc.request.id"]).toBe("21");
    expect(hang.endMs).toBeGreaterThanOrEqual(lookup.endMs);
  });

  it("ends a span with notifications/cancelled as cancelled", async () => {
    const { spans, handler, headers } = await session("session-cancel");

    const pending = await handler(
      post(
        { ...CALL, id: 30, params: { name: "hang", arguments: {} } },
        headers
      ),
      env,
      createExecutionContext()
    );
    await serve(
      handler,
      post(
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 30, reason: "user pressed stop" }
        },
        headers
      )
    );
    await pending.body?.cancel();
    releases.splice(0).forEach((release) => release());
    await settle();

    const [hang] = named(spans, "tools/call hang");
    expect(hang.status.code).toBe(0);
    expect(hang.attributes).toMatchObject({
      "cloudflare.mcp.outcome": "cancelled",
      "error.type": "cancelled"
    });
  });

  it("ends a span whose transport closes first as cancelled", async () => {
    const { spans, transport, handler, headers } =
      await session("session-close");

    const pending = await handler(
      post(
        { ...CALL, id: 40, params: { name: "hang", arguments: {} } },
        headers
      ),
      env,
      createExecutionContext()
    );
    await transport.close();
    await pending.body?.cancel().catch(() => {});
    releases.splice(0).forEach((release) => release());
    await settle();

    const [hang] = named(spans, "tools/call hang");
    expect(hang.attributes["cloudflare.mcp.outcome"]).toBe("cancelled");
    expect(hang.status.code).toBe(0);
  });
});
