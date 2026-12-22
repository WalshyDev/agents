import { describe, expect, it } from "vitest";
import {
  jsonSize,
  describeRequest,
  describeResponse,
  formatTraceparent,
  outcomeOf,
  parseTraceparent,
  withTraceContext,
  type McpSpanContext
} from "../../observability/mcp-tracing/semconv";

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const SPAN_ID = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

const server: McpSpanContext = {
  kind: "server",
  server: { name: "support", version: "1.2.0" },
  network: { transport: "tcp", protocolName: "http" },
  isRegistered: (kind, name) =>
    kind === "tool" ? name === "search_docs" : name === "triage"
};

describe("describeRequest", () => {
  it("names a tools/call span for a registered tool and marks it execute_tool", () => {
    const span = describeRequest(
      {
        id: 7,
        method: "tools/call",
        params: {
          name: "search_docs",
          arguments: { query: "billing" },
          _meta: {
            traceparent: TRACEPARENT,
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "claude-ai",
              version: "0.1.0"
            }
          }
        }
      },
      server
    );

    expect(span.name).toBe("tools/call search_docs");
    expect(span.kind).toBe("server");
    expect(span.attributes).toEqual({
      "mcp.method.name": "tools/call",
      "jsonrpc.request.id": "7",
      "mcp.protocol.version": "2026-07-28",
      "cloudflare.mcp.client.name": "claude-ai",
      "cloudflare.mcp.client.version": "0.1.0",
      "cloudflare.mcp.server.name": "support",
      "cloudflare.mcp.server.version": "1.2.0",
      "network.transport": "tcp",
      "network.protocol.name": "http",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "search_docs"
    });
    expect(span.parent).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      sampled: true
    });
    expect(span.toolArguments).toEqual({ query: "billing" });
  });

  it("leaves out a tool name the server has no handler for", () => {
    const span = describeRequest(
      { id: 1, method: "tools/call", params: { name: "drop_tables" } },
      server
    );

    expect(span.name).toBe("tools/call");
    expect(span.attributes["gen_ai.tool.name"]).toBeUndefined();
    expect(span.target).toEqual({
      kind: "tool",
      name: "drop_tables",
      recorded: "no"
    });
  });

  it("records a prompt name and a resource URI", () => {
    const prompt = describeRequest(
      { id: 1, method: "prompts/get", params: { name: "triage" } },
      server
    );
    const resource = describeRequest(
      { id: 2, method: "resources/read", params: { uri: "docs://billing" } },
      server
    );

    expect(prompt.name).toBe("prompts/get triage");
    expect(prompt.attributes["gen_ai.prompt.name"]).toBe("triage");
    expect(prompt.attributes["gen_ai.operation.name"]).toBeUndefined();
    expect(resource.name).toBe("resources/read");
    expect(resource.attributes["mcp.resource.uri"]).toBe("docs://billing");
    expect(
      describeRequest(
        {
          id: 3,
          method: "resources/read",
          params: { uri: "https://files.example.com/a.pdf?token=s3cr3t#p2" }
        },
        server
      ).attributes["mcp.resource.uri"]
    ).toBe("https://files.example.com/a.pdf");
  });

  it("records a method the specification doesn't define as _OTHER on a server", () => {
    const span = describeRequest({ id: 1, method: "evil/xyz" }, server);
    const client = describeRequest(
      { id: 1, method: "vendor/thing" },
      { kind: "client" }
    );

    expect(span.name).toBe("_OTHER");
    expect(span.attributes["mcp.method.name"]).toBe("_OTHER");
    expect(client.name).toBe("vendor/thing");
  });

  it("takes the client from initialize, and only known protocol versions", () => {
    const known = describeRequest(
      {
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          clientInfo: { name: "cursor", version: "2.1" }
        }
      },
      server
    );
    const unknown = describeRequest(
      {
        id: 0,
        method: "initialize",
        params: { protocolVersion: "9999-01-01" }
      },
      server
    );

    expect(known.attributes["mcp.protocol.version"]).toBe("2025-11-25");
    expect(known.attributes["cloudflare.mcp.client.name"]).toBe("cursor");
    expect(unknown.attributes["mcp.protocol.version"]).toBeUndefined();
  });

  it("defers the name to the outcome when the server has no registry", () => {
    const context: McpSpanContext = { kind: "server" };
    const span = describeRequest(
      { id: 1, method: "tools/call", params: { name: "echo" } },
      context
    );

    expect(span.name).toBe("tools/call");
    expect(
      describeResponse(span, { type: "result", result: { content: [] } }).name
    ).toBe("tools/call echo");
    expect(
      describeResponse(span, {
        type: "error",
        code: -32_602,
        message: "Tool echo not found"
      }).name
    ).toBe("tools/call");
  });
});

describe("describeResponse", () => {
  const call = describeRequest(
    {
      id: 1,
      method: "tools/call",
      params: { name: "search_docs", arguments: {} }
    },
    server
  );

  it("records success with the result and its size", () => {
    const result = { content: [{ type: "text", text: 'ok é "quoted"\n' }] };
    const end = describeResponse(call, { type: "result", result });

    expect(end.outcome).toBe("success");
    expect(end.error).toBeUndefined();
    expect(end.toolResult).toBe(result);
    expect(end.attributes["cloudflare.mcp.response.size"]).toBe(
      new TextEncoder().encode(JSON.stringify(result)).length
    );
  });

  it("marks an isError result a tool error", () => {
    const end = describeResponse(call, {
      type: "result",
      result: { isError: true, content: [] }
    });

    expect(end.outcome).toBe("tool_error");
    expect(end.error).toEqual({ type: "_OTHER" });
    expect(end.attributes["error.type"]).toBe("_OTHER");
  });

  it.each([-32_700, -32_600, -32_601, -32_602, -32_002])(
    "counts %i as an invalid request, not a server error",
    (code) => {
      const end = describeResponse(call, { type: "error", code });

      expect(end.outcome).toBe("invalid_request");
      expect(end.error).toBeUndefined();
      expect(end.attributes["rpc.status_code"]).toBe(String(code));
    }
  );

  it("marks other JSON-RPC errors, exceptions and timeouts server errors", () => {
    const internal = describeResponse(call, {
      type: "error",
      code: -32_603,
      message: "boom"
    });
    const thrown = describeResponse(call, {
      type: "failed",
      error: new TypeError("bad")
    });
    const timeout = describeResponse(call, { type: "timeout" });

    expect(internal.outcome).toBe("server_error");
    expect(internal.error).toEqual({ type: "-32603", message: "boom" });
    expect(thrown.error).toEqual({ type: "TypeError", message: "bad" });
    expect(timeout.error).toEqual({ type: "timeout" });
  });

  it("names an exception by its class", () => {
    class TicketBackendError extends Error {}
    const end = describeResponse(call, {
      type: "failed",
      error: new TicketBackendError("down")
    });
    const odd = describeResponse(call, { type: "failed", error: "a string" });

    expect(end.error?.type).toBe("TicketBackendError");
    expect(odd.error?.type).toBe("_OTHER");
  });

  it("records a cancellation without an error status", () => {
    const cancelled = describeResponse(call, { type: "cancelled" });
    const abandoned = describeResponse(call, {
      type: "cancelled",
      reason: "abandoned"
    });

    expect(cancelled.outcome).toBe("cancelled");
    expect(cancelled.error).toBeUndefined();
    expect(cancelled.attributes["error.type"]).toBe("cancelled");
    expect(abandoned.attributes["error.type"]).toBe("abandoned");
  });

  it("records auth failures with their HTTP status and no error status", () => {
    const end = describeResponse(call, { type: "auth_failed", status: 403 });

    expect(end.outcome).toBe("auth_failed");
    expect(end.error).toBeUndefined();
    expect(end.attributes["http.response.status_code"]).toBe(403);
  });

  it("marks an invalid request a failure on the client", () => {
    const client = describeRequest(
      { id: 1, method: "tools/call", params: { name: "x" } },
      { kind: "client" }
    );
    const end = describeResponse(client, { type: "error", code: -32_602 });

    expect(end.outcome).toBe("invalid_request");
    expect(end.error?.type).toBe("-32602");
  });

  it("records the negotiated protocol version and server on initialize", () => {
    const initialize = describeRequest(
      {
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" }
      },
      { kind: "client" }
    );
    const end = describeResponse(initialize, {
      type: "result",
      result: {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "support", version: "1.0.0" }
      }
    });

    expect(end.attributes["mcp.protocol.version"]).toBe("2025-06-18");
    expect(end.attributes["cloudflare.mcp.server.name"]).toBe("support");
  });

  it("decides outcomes from the method", () => {
    expect(
      outcomeOf(
        { method: "resources/read" },
        { type: "result", result: { isError: true } }
      )
    ).toBe("success");
  });
});

describe("jsonSize", () => {
  it.each<[string, unknown]>([
    ["null", null],
    ["numbers", [1, -2.5, 1e21, Number.NaN]],
    ["strings", 'tab\tquote"slash\\é😀\u0001'],
    [
      "objects",
      { a: 1, b: undefined, c: [undefined, () => 1], d: { e: true } }
    ],
    ["dates", { at: new Date(0) }],
    ["empty", { list: [], map: {} }]
  ])("counts %s as JSON.stringify does", (_name, value) => {
    expect(jsonSize(value)).toBe(
      new TextEncoder().encode(JSON.stringify(value)).length
    );
  });

  it("gives up on values JSON can't hold", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;

    expect(jsonSize(cycle)).toBeUndefined();
    expect(jsonSize({ big: 1n })).toBeUndefined();
  });
});

describe("trace context", () => {
  it("parses and formats traceparent", () => {
    expect(parseTraceparent(TRACEPARENT, "vendor=1")).toEqual({
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      sampled: true,
      tracestate: "vendor=1"
    });
    expect(
      formatTraceparent({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: false })
    ).toBe(`00-${TRACE_ID}-${SPAN_ID}-00`);
  });

  it.each([
    undefined,
    42,
    "garbage",
    `ff-${TRACE_ID}-${SPAN_ID}-01`,
    `00-${"0".repeat(32)}-${SPAN_ID}-01`,
    `00-${TRACE_ID}-${"0".repeat(16)}-01`
  ])("rejects %s", (value) => {
    expect(parseTraceparent(value)).toBeUndefined();
  });

  it("merges trace context into a caller's _meta", () => {
    const params = {
      name: "search_docs",
      _meta: { progressToken: 5, tracestate: "stale=1" }
    };
    const next = withTraceContext(params, {
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      sampled: true
    });

    expect(next).toEqual({
      name: "search_docs",
      _meta: { progressToken: 5, traceparent: TRACEPARENT }
    });
    expect(params._meta.tracestate).toBe("stale=1");
    expect(
      withTraceContext(undefined, { ...parseTraceparent(TRACEPARENT)! })
    ).toEqual({
      _meta: { traceparent: TRACEPARENT }
    });
  });
});
