import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import { McpServer, Server, requireScopes } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMcpHandler, traceMcpAuth } from "../../mcp/server";
import {
  memoryExporter,
  type MemoryExporter,
  type OTLPTraceRequest,
  type TracingWarning
} from "../../observability/otlp/otlp";

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const CALLER_SPAN_ID = "b7ad6b7169203331";
const HTTP_SPAN_ID = "00f067aa0ba902b7";

function modernRequest(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    headers?: Record<string, string>;
    meta?: Record<string, unknown>;
  } = {}
) {
  const name = typeof params.name === "string" ? params.name : undefined;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {
          name: "claude-ai",
          version: "0.9.1"
        },
        "io.modelcontextprotocol/clientCapabilities": {},
        ...options.meta
      }
    }
  });
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name && { "Mcp-Name": name }),
      ...options.headers
    },
    body
  });
}

function legacyRequest(id: number, method: string, params: unknown) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
      Accept: "application/json, text/event-stream"
    },
    body
  });
}

function supportServer() {
  const server = new McpServer({ name: "support", version: "1.2.0" });
  server.registerTool(
    "search_docs",
    { inputSchema: { query: z.string() } },
    async ({ query }) => ({
      content: [{ type: "text" as const, text: `results for ${query}` }]
    })
  );
  server.registerTool(
    "create_ticket",
    { inputSchema: { title: z.string() } },
    async () => ({
      isError: true,
      content: [{ type: "text" as const, text: "queue is full" }]
    })
  );
  server.registerTool(
    "delete_project",
    {
      inputSchema: {},
      scopeChallenge: requireScopes("projects:write")
    },
    async () => ({ content: [] })
  );
  return server;
}

async function serve(
  handler: ReturnType<typeof createMcpHandler>,
  request: Request,
  bindings: unknown = env
) {
  const ctx = createExecutionContext();
  const response = await handler(request, bindings, ctx);
  const body = await response.text();
  await waitOnExecutionContext(ctx);
  return { response, body };
}

function only(spans: MemoryExporter) {
  const exported = spans.spans();
  expect(exported).toHaveLength(1);
  return exported[0];
}

describe("createMcpHandler tracing", () => {
  it("records a SERVER span for a tools/call with the MCP attributes", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans } }
    });

    const { response } = await serve(
      handler,
      modernRequest("tools/call", {
        name: "search_docs",
        arguments: { query: "billing" }
      })
    );

    expect(response.status).toBe(200);
    const span = only(spans);
    expect(span.name).toBe("tools/call search_docs");
    expect(span.kind).toBe(2);
    expect(span.scope).toBe("agents/mcp");
    expect(span.parentSpanId).toBeUndefined();
    expect(span.status).toEqual({ code: 0 });
    expect(span.attributes).toMatchObject({
      "mcp.method.name": "tools/call",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "search_docs",
      "jsonrpc.request.id": "1",
      "mcp.protocol.version": "2026-07-28",
      "cloudflare.mcp.client.name": "claude-ai",
      "cloudflare.mcp.client.version": "0.9.1",
      "cloudflare.mcp.server.name": "support",
      "cloudflare.mcp.server.version": "1.2.0",
      "cloudflare.mcp.outcome": "success",
      "network.transport": "tcp",
      "network.protocol.name": "http",
      "gen_ai.tool.call.arguments": JSON.stringify({ query: "billing" })
    });
    expect(String(span.attributes["gen_ai.tool.call.result"])).toContain(
      "results for billing"
    );
    expect(span.attributes["cloudflare.mcp.response.size"]).toBeGreaterThan(0);
  });

  it("parents the span on _meta.traceparent and links the HTTP context", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans } }
    });

    await serve(
      handler,
      modernRequest(
        "tools/list",
        {},
        {
          meta: { traceparent: `00-${TRACE_ID}-${CALLER_SPAN_ID}-01` },
          headers: {
            traceparent: `00-1f7651916cd43dd8448eb211c80319cd-${HTTP_SPAN_ID}-01`
          }
        }
      )
    );

    const span = only(spans);
    expect(span.traceId).toBe(TRACE_ID);
    expect(span.parentSpanId).toBe(CALLER_SPAN_ID);
    expect(span.links).toEqual([
      { traceId: "1f7651916cd43dd8448eb211c80319cd", spanId: HTTP_SPAN_ID }
    ]);
    expect(span.attributes["gen_ai.operation.name"]).toBeUndefined();
  });

  it("marks an isError result a tool error", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans } }
    });

    await serve(
      handler,
      modernRequest("tools/call", {
        name: "create_ticket",
        arguments: { title: "printer on fire" }
      })
    );

    const span = only(spans);
    expect(span.status.code).toBe(2);
    expect(span.attributes).toMatchObject({
      "cloudflare.mcp.outcome": "tool_error",
      "error.type": "_OTHER"
    });
  });

  it("leaves out the name of a tool the server doesn't have", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans } }
    });

    await serve(
      handler,
      modernRequest("tools/call", { name: "rm_rf", arguments: {} })
    );

    const span = only(spans);
    expect(span.name).toBe("tools/call");
    expect(span.attributes["gen_ai.tool.name"]).toBeUndefined();
    expect(span.attributes["cloudflare.mcp.outcome"]).toBe("invalid_request");
    expect(span.status.code).toBe(0);
  });

  it("stops recording payloads with storeArguments and storeResults", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: {
        tracing: { exporter: spans },
        storeArguments: false,
        storeResults: false
      }
    });

    await serve(
      handler,
      modernRequest("tools/call", {
        name: "search_docs",
        arguments: { query: "secret" }
      })
    );

    const span = only(spans);
    expect(span.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(span.attributes["gen_ai.tool.call.result"]).toBeUndefined();
    expect(span.attributes["cloudflare.mcp.response.size"]).toBeGreaterThan(0);
  });

  it("follows the tracing's content settings for payloads", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans, content: false } }
    });

    await serve(
      handler,
      modernRequest("tools/call", {
        name: "search_docs",
        arguments: { query: "secret" }
      })
    );

    expect(
      only(spans).attributes["gen_ai.tool.call.arguments"]
    ).toBeUndefined();
  });

  it("records 2025-era traffic served through Legacy compatibility", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans } }
    });

    await serve(
      handler,
      legacyRequest(0, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "cursor", version: "2.1.0" }
      })
    );

    const span = only(spans);
    expect(span.name).toBe("initialize");
    expect(span.attributes).toMatchObject({
      "mcp.method.name": "initialize",
      "mcp.protocol.version": "2025-11-25",
      "cloudflare.mcp.client.name": "cursor",
      "cloudflare.mcp.client.version": "2.1.0",
      "cloudflare.mcp.outcome": "success"
    });
  });

  it("records a request refused for its scopes as auth_failed", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans } }
    });
    const response = await handler.fetch(
      modernRequest("tools/call", {
        name: "delete_project",
        arguments: { reason: "SECRET-SCOPE" }
      }),
      { authInfo: { token: "t", clientId: "c", scopes: [] } }
    );
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(response.status).toBe(403);
    const span = only(spans);
    expect(span.name).toBe("tools/call");
    expect(span.attributes).toMatchObject({
      "mcp.method.name": "tools/call",
      "cloudflare.mcp.outcome": "auth_failed",
      "http.response.status_code": 403
    });
    expect(span.attributes["gen_ai.tool.name"]).toBeUndefined();
    // A refused request never reached the tool: no payloads.
    expect(JSON.stringify(span)).not.toContain("SECRET-SCOPE");
  });

  describe("a request refused for its scopes", () => {
    const NO_SCOPES = { authInfo: { token: "t", clientId: "c", scopes: [] } };

    async function refuse(request: Request) {
      const spans = memoryExporter();
      const handler = createMcpHandler(() => supportServer(), {
        mcpTracing: { tracing: { exporter: spans } }
      });

      const response = await handler.fetch(request, NO_SCOPES);
      await response.text();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(response.status).toBe(403);
      return spans;
    }

    function legacyCall(traceparent: string) {
      return legacyRequest(7, "tools/call", {
        name: "delete_project",
        arguments: {},
        _meta: { traceparent }
      });
    }

    it("keeps the caller's trace and client name", async () => {
      const spans = await refuse(
        modernRequest(
          "tools/call",
          { name: "delete_project", arguments: {} },
          { meta: { traceparent: `00-${TRACE_ID}-${CALLER_SPAN_ID}-01` } }
        )
      );

      const span = only(spans);
      expect(span.traceId).toBe(TRACE_ID);
      expect(span.parentSpanId).toBe(CALLER_SPAN_ID);
      expect(span.attributes).toMatchObject({
        "mcp.method.name": "tools/call",
        "cloudflare.mcp.client.name": "claude-ai",
        "cloudflare.mcp.outcome": "auth_failed"
      });
      expect(span.attributes["jsonrpc.request.id"]).toBeUndefined();
    });

    it("names a 2025-era request's method and keeps its trace", async () => {
      const spans = await refuse(
        legacyCall(`00-${TRACE_ID}-${CALLER_SPAN_ID}-01`)
      );

      const span = only(spans);
      expect(span.name).toBe("tools/call");
      expect(span.traceId).toBe(TRACE_ID);
      expect(span.parentSpanId).toBe(CALLER_SPAN_ID);
      expect(span.attributes["cloudflare.mcp.outcome"]).toBe("auth_failed");
    });

    it("records nothing when the caller's trace is unsampled", async () => {
      const spans = await refuse(
        modernRequest(
          "tools/call",
          { name: "delete_project", arguments: {} },
          { meta: { traceparent: `00-${TRACE_ID}-${CALLER_SPAN_ID}-00` } }
        )
      );

      expect(spans.spans()).toEqual([]);
    });

    it("records nothing when a 2025-era caller's trace is unsampled", async () => {
      const spans = await refuse(
        legacyCall(`00-${TRACE_ID}-${CALLER_SPAN_ID}-00`)
      );

      expect(spans.spans()).toEqual([]);
    });

    it("reads a body the caller already parsed", async () => {
      const spans = memoryExporter();
      const handler = createMcpHandler(() => supportServer(), {
        mcpTracing: { tracing: { exporter: spans } }
      });
      const request = modernRequest(
        "tools/call",
        { name: "delete_project", arguments: {} },
        { meta: { traceparent: `00-${TRACE_ID}-${CALLER_SPAN_ID}-01` } }
      );
      const parsedBody: unknown = await request.clone().json();

      const response = await handler.fetch(request, {
        ...NO_SCOPES,
        parsedBody
      });
      await response.text();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(response.status).toBe(403);
      expect(only(spans).traceId).toBe(TRACE_ID);
    });
  });

  it("defaults to the OTLP binding and passes spans to waitUntil", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer());
    const ctx = createExecutionContext();
    const waitUntil = vi.spyOn(ctx, "waitUntil");

    const response = await handler(
      modernRequest("tools/list"),
      { OTLP: spans },
      ctx
    );
    await response.text();
    await waitOnExecutionContext(ctx);

    expect(waitUntil).toHaveBeenCalled();
    expect(only(spans).name).toBe("tools/list");
  });

  it("records nothing with tracing: false", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: false
    });

    await serve(handler, modernRequest("tools/list"), { OTLP: spans });

    expect(spans.spans()).toEqual([]);
  });

  it("keeps serving when the binding refuses MCP spans, and still sends tool calls", async () => {
    const accepted: OTLPTraceRequest[] = [];
    const warnings: TracingWarning[] = [];
    // A sink that refuses every span without gen_ai.operation.name.
    const sink = {
      async ingest(payload: OTLPTraceRequest) {
        const spans = payload.resourceSpans.flatMap((resource) =>
          resource.scopeSpans.flatMap((scope) => scope.spans)
        );
        const refused = spans.some(
          (span) =>
            !span.attributes.some(
              (attribute) => attribute.key === "gen_ai.operation.name"
            )
        );
        if (refused) {
          throw new TypeError("refused");
        }
        accepted.push(payload);
        return new Response(null);
      }
    };
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: {
        tracing: {
          exporter: sink,
          onError: (warning) => warnings.push(warning)
        }
      }
    });

    const list = await serve(handler, modernRequest("tools/list"));
    const call = await serve(
      handler,
      modernRequest("tools/call", {
        name: "search_docs",
        arguments: { query: "x" }
      })
    );

    expect(list.response.status).toBe(200);
    expect(call.response.status).toBe(200);
    expect(accepted).toHaveLength(1);
    expect(warnings).toMatchObject([
      { name: "export_failed", fields: { error_type: "type_error" } }
    ]);
  });

  it("caps each payload at 64 KiB with a marker", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(
      () => {
        const server = supportServer();
        server.registerTool("export_logs", { inputSchema: {} }, async () => ({
          content: [{ type: "text" as const, text: "x".repeat(200_000) }]
        }));
        return server;
      },
      { mcpTracing: { tracing: { exporter: spans } } }
    );

    await serve(
      handler,
      modernRequest("tools/call", { name: "export_logs", arguments: {} })
    );

    const result = String(only(spans).attributes["gen_ai.tool.call.result"]);
    expect(new TextEncoder().encode(result).length).toBeLessThanOrEqual(
      64 * 1024
    );
    expect(result).toMatch(/…\[truncated: \d+ bytes\]$/);
    // The size is the whole result's, not the recorded prefix's.
    expect(
      only(spans).attributes["cloudflare.mcp.response.size"]
    ).toBeGreaterThan(200_000);
  });

  it("decides payloads per tool and redacts them", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: {
        tracing: { exporter: spans },
        storeArguments: (toolName) => toolName === "search_docs",
        storeResults: (toolName) => toolName !== "search_docs",
        redact: (_toolName, payloads) => ({
          ...payloads,
          arguments: { query: "[redacted]" }
        })
      }
    });

    await serve(
      handler,
      modernRequest("tools/call", {
        name: "search_docs",
        arguments: { query: "my api key" }
      })
    );

    const span = only(spans);
    expect(span.attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ query: "[redacted]" })
    );
    expect(span.attributes["gen_ai.tool.call.result"]).toBeUndefined();
  });

  it("records no payload when redact throws", async () => {
    const spans = memoryExporter();
    const warnings: TracingWarning[] = [];
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: {
        tracing: {
          exporter: spans,
          onError: (warning) => warnings.push(warning)
        },
        redact: () => {
          throw new Error("no");
        }
      }
    });

    await serve(
      handler,
      modernRequest("tools/call", {
        name: "search_docs",
        arguments: { query: "secret" }
      })
    );

    const span = only(spans);
    expect(span.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(span.attributes["gen_ai.tool.call.result"]).toBeUndefined();
    expect(warnings).toMatchObject([
      { name: "tracing_failed", fields: { operation: "redact" } }
    ]);
  });

  it("passes spans to the ctx given to handler.fetch()", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: spans } }
    });
    const ctx = createExecutionContext();
    const waitUntil = vi.spyOn(ctx, "waitUntil");

    const response = await handler.fetch(modernRequest("tools/list"), { ctx });
    await response.text();
    await waitOnExecutionContext(ctx);

    expect(waitUntil).toHaveBeenCalled();
    expect(only(spans).name).toBe("tools/list");
  });

  it("keeps a request alive only for its own spans' export", async () => {
    let releaseSlow: (() => void) | undefined;
    const delivered: string[] = [];
    const sink = {
      async ingest(payload: OTLPTraceRequest) {
        const spans = payload.resourceSpans.flatMap((resource) =>
          resource.scopeSpans.flatMap((scope) => scope.spans)
        );
        const slow = spans.some((span) =>
          span.attributes.some(
            (attribute) =>
              attribute.key === "gen_ai.tool.call.arguments" &&
              "stringValue" in attribute.value &&
              attribute.value.stringValue.includes("slow")
          )
        );
        if (slow) {
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
        }
        delivered.push(...spans.map((span) => span.spanId));
        return new Response(null);
      }
    };
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: { tracing: { exporter: sink } }
    });
    const call = (query: string) =>
      modernRequest("tools/call", {
        name: "search_docs",
        arguments: { query }
      });

    const slowCtx = createExecutionContext();
    const slow = await handler(call("slow"), env, slowCtx);
    await slow.text();
    const slowDone = waitOnExecutionContext(slowCtx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(releaseSlow).toBeDefined();

    const fastCtx = createExecutionContext();
    const fast = await handler(call("fast"), env, fastCtx);
    await fast.text();

    const fastSettled = await Promise.race([
      waitOnExecutionContext(fastCtx).then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1000))
    ]);
    expect(fastSettled).toBe(true);
    expect(delivered).toHaveLength(1);

    releaseSlow?.();
    await slowDone;
    expect(delivered).toHaveLength(2);
  });

  it("keeps serving when ingest throws synchronously", async () => {
    const warnings: TracingWarning[] = [];
    const sink = {
      ingest(): Promise<Response> {
        throw new TypeError("refused");
      }
    };
    const handler = createMcpHandler(() => supportServer(), {
      mcpTracing: {
        tracing: {
          exporter: sink,
          onError: (warning) => warnings.push(warning)
        }
      }
    });

    const { response } = await serve(handler, modernRequest("tools/list"));

    expect(response.status).toBe(200);
    expect(warnings).toMatchObject([
      { name: "export_failed", fields: { error_type: "type_error" } }
    ]);
  });

  it("records a handler that throws", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(
      () => {
        const server = new Server(
          { name: "low-level", version: "1.0.0" },
          { capabilities: { tools: {} } }
        );
        server.setRequestHandler("tools/call", () => {
          throw new Error("boom");
        });
        return server;
      },
      { mcpTracing: { tracing: { exporter: spans } } }
    );

    await serve(
      handler,
      modernRequest("tools/call", { name: "explode", arguments: {} })
    );

    const span = only(spans);
    expect(span.name).toBe("tools/call explode");
    expect(span.status.code).toBe(2);
    expect(span.attributes).toMatchObject({
      "cloudflare.mcp.outcome": "server_error",
      "rpc.status_code": "-32603",
      "error.type": "-32603"
    });
  });
});

describe("traceMcpAuth", () => {
  /** An OAuth wrapper that refuses requests without a bearer token. */
  function guarded(inner: ReturnType<typeof createMcpHandler>) {
    return {
      fetch(request: Request, bindings: unknown, ctx: ExecutionContext) {
        if (!request.headers.get("authorization")) {
          return new Response("Unauthorized", { status: 401 });
        }
        return inner(request, bindings, ctx);
      }
    };
  }

  it("records a request the OAuth layer refused as auth_failed", async () => {
    const spans = memoryExporter();
    const tracing = { exporter: spans };
    const worker = traceMcpAuth(
      guarded(
        createMcpHandler(() => supportServer(), { mcpTracing: { tracing } })
      ),
      { mcpTracing: { tracing } }
    );
    const ctx = createExecutionContext();

    const response = await worker.fetch(
      legacyRequest(0, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "cursor", version: "2.1.0" }
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(401);
    expect(only(spans).attributes).toMatchObject({
      "mcp.method.name": "initialize",
      "cloudflare.mcp.client.name": "cursor",
      "cloudflare.mcp.outcome": "auth_failed",
      "http.response.status_code": 401
    });
  });

  it("leaves a request the MCP server handled to the server", async () => {
    const spans = memoryExporter();
    const tracing = { exporter: spans };
    const worker = traceMcpAuth(
      guarded(
        createMcpHandler(() => supportServer(), { mcpTracing: { tracing } })
      ),
      { mcpTracing: { tracing } }
    );
    const ctx = createExecutionContext();
    const request = modernRequest(
      "tools/list",
      {},
      {
        headers: { Authorization: "Bearer token" }
      }
    );

    const response = await worker.fetch(request, env, ctx);
    await response.text();
    await waitOnExecutionContext(ctx);

    expect(only(spans).attributes["cloudflare.mcp.outcome"]).toBe("success");
  });

  it("wraps a frozen handler", async () => {
    const spans = memoryExporter();
    const worker = traceMcpAuth(
      Object.freeze({ fetch: () => new Response(null, { status: 401 }) }),
      { mcpTracing: { tracing: { exporter: spans } } }
    );
    const ctx = createExecutionContext();

    const response = await worker.fetch(modernRequest("tools/list"), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(401);
    expect(only(spans).attributes["mcp.method.name"]).toBe("tools/list");
  });

  it("ignores routes that aren't MCP", async () => {
    const spans = memoryExporter();
    const worker = traceMcpAuth(
      { fetch: () => new Response(null, { status: 401 }) },
      { mcpTracing: { tracing: { exporter: spans } } }
    );
    const ctx = createExecutionContext();

    await worker.fetch(new Request("http://example.com/admin"), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(spans.spans()).toEqual([]);
  });
});
