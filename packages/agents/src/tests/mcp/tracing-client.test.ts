import { InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  agentMcpTracing,
  DECLARES_TRACING,
  declaresTracing
} from "../../mcp/client/manager";
import {
  createMcpSdkClient,
  normalizeMcpClientOptions
} from "../../mcp/client/runtime";
import {
  describeMcpToolCall,
  type MCPConnectionIdentity
} from "../../observability/mcp-tool-call";
import { instrumentClient } from "../../observability/mcp-tracing/client";
import {
  AGENT_RECORDING,
  resolveMcpTracer
} from "../../observability/mcp-tracing/recorder";
import {
  instrumentNextConnect,
  upstreamTraces
} from "../../observability/mcp-tracing/server";
import {
  memoryExporter,
  type MemoryExporter
} from "../../observability/otlp/otlp";
import { otlpSpans, otlpTracing } from "../../observability/otlp/tracing";
import { runInToolSpan } from "../../observability/tracing/tool-span";

const noCatalog = {
  tools: () => {},
  prompts: () => {},
  resources: () => {}
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * A traced v2 client connected in memory to a traced v2 server. The client
 * sends spans to `sink` (shared with an agent's tracing when a test wants
 * it); the server has a sink of its own.
 */
async function connect(sink: MemoryExporter = memoryExporter()) {
  const serverSpans = memoryExporter();
  const seenMeta: Record<string, unknown>[] = [];
  let release: (() => void) | undefined;

  const server = new McpServer({ name: "support", version: "1.0.0" });
  server.registerTool(
    "search_docs",
    { inputSchema: { query: z.string() } },
    async ({ query }, ctx) => {
      seenMeta.push({ ...ctx.mcpReq._meta });
      return { content: [{ type: "text" as const, text: `found ${query}` }] };
    }
  );
  server.registerTool("hang", { inputSchema: {} }, async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { content: [] };
  });
  const serverTracer = resolveMcpTracer(
    { tracing: { exporter: serverSpans } },
    {}
  )!;
  instrumentNextConnect(server, { tracer: () => serverTracer });

  const { client } = createMcpSdkClient(
    { name: "support-agent", version: "0.1.0" },
    normalizeMcpClientOptions(),
    undefined,
    undefined,
    noCatalog,
    {
      tracer: resolveMcpTracer({ tracing: { exporter: sink } }, {})!,
      serverAddress: "mcp.example.com",
      serverPort: 443
    }
  );

  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  return {
    client,
    clientSpans: sink,
    serverSpans,
    seenMeta,
    release: () => release?.()
  };
}

/**
 * An agent tracing on `sink`, with an `execute_tool` span open while `fn`
 * runs, as a tracer runs a tool's `execute`.
 */
async function underExecuteTool<T>(sink: MemoryExporter, fn: () => Promise<T>) {
  const tracing = otlpTracing({ exporter: sink, runtime: null });
  const spans = otlpSpans(tracing);
  const tool = spans.start("execute_tool tool_support_search_docs", {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": "tool_support_search_docs"
  });

  await spans.run(tool, () => runInToolSpan(tool, fn));
  tool.finish();
  await tracing.flush();
  await settle();

  return sink.spans().find((span) => span.spanId === tool.spanId)!;
}

const identity: MCPConnectionIdentity = {
  url: new URL("https://mcp.example.com/mcp"),
  transport: "streamable-http",
  protocolVersion: undefined,
  sessionId: undefined,
  client: { name: "support-agent", version: "0.1.0" },
  server: { name: "support", version: "1.0.0" }
};

/** A `tools/call` as `MCPClientManager.callTool` makes it. */
const managerCall = <R>(toolName: string, call: () => Promise<R>) =>
  describeMcpToolCall(toolName, () => identity, undefined, call);

const named = (sink: MemoryExporter, name: string) =>
  sink.spans().filter((span) => span.name === name);

describe("MCP client tracing", () => {
  it("records CLIENT spans, and the server's span joins the client's trace", async () => {
    const { client, clientSpans, serverSpans, seenMeta } = await connect();

    await client.callTool({
      name: "search_docs",
      arguments: { query: "refunds" },
      _meta: { progressToken: "p-1" }
    });
    await settle();

    const [call] = named(clientSpans, "tools/call search_docs");
    const [handled] = named(serverSpans, "tools/call search_docs");

    expect(named(clientSpans, "initialize")).toHaveLength(1);
    expect(call.kind).toBe(3);
    expect(call.attributes).toMatchObject({
      "mcp.method.name": "tools/call",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "search_docs",
      "cloudflare.mcp.client.name": "support-agent",
      "cloudflare.mcp.server.name": "support",
      "cloudflare.mcp.outcome": "success",
      "server.address": "mcp.example.com",
      "server.port": 443,
      "gen_ai.tool.call.arguments": JSON.stringify({ query: "refunds" })
    });
    expect(handled.traceId).toBe(call.traceId);
    expect(handled.parentSpanId).toBe(call.spanId);
    expect(seenMeta[0]).toMatchObject({
      progressToken: "p-1",
      traceparent: `00-${call.traceId}-${call.spanId}-01`
    });
  });

  it("records a refused call as a failed client span", async () => {
    const { client, clientSpans } = await connect();

    await expect(
      client.callTool({ name: "missing", arguments: {} })
    ).rejects.toThrow();
    await settle();

    const [call] = named(clientSpans, "tools/call missing");
    expect(call.status.code).toBe(2);
    expect(call.attributes).toMatchObject({
      "cloudflare.mcp.outcome": "invalid_request",
      "error.type": "-32602",
      "rpc.status_code": "-32602"
    });
  });

  it("records a timeout as a server error", async () => {
    const { client, clientSpans, release } = await connect();

    await expect(
      client.callTool({ name: "hang", arguments: {} }, { timeout: 20 })
    ).rejects.toThrow();
    release();
    await settle();

    const [call] = named(clientSpans, "tools/call hang");
    expect(call.status.code).toBe(2);
    expect(call.attributes).toMatchObject({
      "cloudflare.mcp.outcome": "server_error",
      "error.type": "timeout"
    });
  });

  it("records an abort as a cancellation", async () => {
    const { client, clientSpans, release } = await connect();
    const controller = new AbortController();

    const call = client.callTool(
      { name: "hang", arguments: {} },
      { signal: controller.signal }
    );
    await settle();
    controller.abort();
    await expect(call).rejects.toThrow();
    release();
    await settle();

    const [span] = named(clientSpans, "tools/call hang");
    expect(span.status.code).toBe(0);
    expect(span.attributes).toMatchObject({
      "cloudflare.mcp.outcome": "cancelled",
      "error.type": "cancelled"
    });
  });

  it("records an AbortError the caller's signal doesn't show as a cancellation", async () => {
    const sink = memoryExporter();
    const { client } = fakeClient(sink, () => {
      throw new DOMException("The operation was aborted", "AbortError");
    });

    await client.request(toolsCall("echo")).catch(() => {});
    await settle();

    const [span] = named(sink, "tools/call echo");
    expect(span.attributes["cloudflare.mcp.outcome"]).toBe("cancelled");
    expect(span.attributes["rpc.status_code"]).toBeUndefined();
  });

  it("leaves a call the execute_tool span describes to that span, and sends its context", async () => {
    const sink = memoryExporter();
    const { client, serverSpans, seenMeta } = await connect(sink);

    const executeTool = await underExecuteTool(sink, () =>
      managerCall("search_docs", () =>
        client.callTool({ name: "search_docs", arguments: { query: "x" } })
      )
    );
    const [handled] = named(serverSpans, "tools/call search_docs");

    expect(named(sink, "tools/call search_docs")).toEqual([]);
    expect(executeTool.attributes).toMatchObject({
      "gen_ai.tool.name": "tool_support_search_docs",
      "mcp.method.name": "tools/call",
      "cloudflare.mcp.tool.name": "search_docs",
      "cloudflare.mcp.server.name": "support",
      "cloudflare.mcp.outcome": "success"
    });
    expect(
      executeTool.attributes["gen_ai.tool.call.arguments"]
    ).toBeUndefined();
    expect(seenMeta[0]?.traceparent).toBe(
      `00-${executeTool.traceId}-${executeTool.spanId}-01`
    );
    expect(handled.parentSpanId).toBe(executeTool.spanId);
    expect(handled.traceId).toBe(executeTool.traceId);
  });

  it("gives a second MCP call under one execute_tool span its own CLIENT span", async () => {
    const sink = memoryExporter();
    const { client } = await connect(sink);

    const executeTool = await underExecuteTool(sink, async () => {
      await managerCall("search_docs", () =>
        client.callTool({ name: "search_docs", arguments: { query: "a" } })
      );
      await managerCall("search_docs", () =>
        client.callTool({ name: "search_docs", arguments: { query: "b" } })
      );
    });

    const calls = named(sink, "tools/call search_docs");
    expect(calls).toHaveLength(1);
    expect(calls[0].parentSpanId).toBe(executeTool.spanId);
    expect(calls[0].attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ query: "b" })
    );
    expect(executeTool.attributes["cloudflare.mcp.outcome"]).toBe("success");
  });

  it("records a CLIENT span under execute_tool for a call the span doesn't describe", async () => {
    const sink = memoryExporter();
    const { client } = await connect(sink);

    const executeTool = await underExecuteTool(sink, () =>
      client.callTool({ name: "search_docs", arguments: { query: "x" } })
    );

    const [call] = named(sink, "tools/call search_docs");
    expect(call.parentSpanId).toBe(executeTool.spanId);
    expect(executeTool.attributes["mcp.method.name"]).toBeUndefined();
  });

  it("links, not parents, an agent span that goes to another sink", async () => {
    const agentSink = memoryExporter();
    const { client, clientSpans } = await connect();

    const executeTool = await underExecuteTool(agentSink, () =>
      client.callTool({ name: "search_docs", arguments: { query: "x" } })
    );

    const [call] = named(clientSpans, "tools/call search_docs");
    expect(call.parentSpanId).toBeUndefined();
    expect(call.traceId).not.toBe(executeTool.traceId);
    expect(call.links).toEqual([
      { traceId: executeTool.traceId, spanId: executeTool.spanId }
    ]);
    expect(executeTool.attributes["mcp.method.name"]).toBeUndefined();
  });

  it("parents a CLIENT span on the agent span it runs under", async () => {
    const sink = memoryExporter();
    const { client } = await connect(sink);
    const tracing = otlpTracing({ exporter: sink, runtime: null });
    const spans = otlpSpans(tracing);

    const turn = spans.start("invoke_agent support", {
      "gen_ai.operation.name": "invoke_agent"
    });
    await spans.run(turn, () => client.listTools());
    turn.finish();
    await settle();

    const [list] = named(sink, "tools/list");
    expect(list.parentSpanId).toBe(turn.spanId);
    expect(list.traceId).toBe(turn.traceId);
  });

  it("records nothing for an unsampled caller, and sends its context on with -00", async () => {
    const { client, clientSpans, serverSpans, seenMeta } = await connect();
    const traceparent =
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00";

    await client.callTool({
      name: "search_docs",
      arguments: { query: "x" },
      _meta: { traceparent }
    });
    await settle();

    expect(named(clientSpans, "tools/call search_docs")).toEqual([]);
    expect(named(serverSpans, "tools/call search_docs")).toEqual([]);
    expect(seenMeta[0]?.traceparent).toBe(traceparent);
  });
});

/** A client that answers every request with `answer`, traced to `sink`. */
function fakeClient(
  sink: MemoryExporter,
  answer: (message: { params: { name: string } }) => unknown = () => ({
    content: []
  })
) {
  const sent: { params: { name: string; _meta?: Record<string, unknown> } }[] =
    [];
  const client = {
    async request(message: { params: { name: string } }) {
      sent.push(message);
      return answer(message);
    }
  };
  instrumentClient(client, {
    tracer: resolveMcpTracer({ tracing: { exporter: sink } }, {})!
  });

  return { client, sent };
}

const toolsCall = (name: string, meta?: Record<string, unknown>) => ({
  method: "tools/call",
  params: { name, ...(meta && { _meta: meta }) }
});

describe("calls made while a described call is open", () => {
  it("records a call an elicitation handler makes through the manager", async () => {
    const sink = memoryExporter();
    const lookup = fakeClient(sink);
    const book = fakeClient(sink, async () => {
      await managerCall("lookup_user", () =>
        lookup.client.request(toolsCall("lookup_user"))
      );
      return { content: [] };
    });

    const executeTool = await underExecuteTool(sink, () =>
      managerCall("book", () => book.client.request(toolsCall("book")))
    );

    const [nested] = named(sink, "tools/call lookup_user");
    expect(named(sink, "tools/call book")).toEqual([]);
    expect(nested.parentSpanId).toBe(executeTool.spanId);
    expect(lookup.sent[0].params._meta?.traceparent).toBe(
      `00-${nested.traceId}-${nested.spanId}-01`
    );
  });

  it("records a call an elicitation handler makes on the client directly, whatever the tool", async () => {
    const sink = memoryExporter();
    const lookup = fakeClient(sink);
    const book = fakeClient(sink, async (message) => {
      if (message.params.name === "book") {
        await lookup.client.request(toolsCall("lookup_user"));
        await lookup.client.request(toolsCall("book"));
      }
      return { content: [] };
    });

    await underExecuteTool(sink, () =>
      managerCall("book", () => book.client.request(toolsCall("book")))
    );

    expect(named(sink, "tools/call lookup_user")).toHaveLength(1);
    expect(named(sink, "tools/call book")).toHaveLength(1);
    expect(book.sent).toHaveLength(1);
  });

  it("records a CLIENT span for another tool the described call's work calls", async () => {
    const sink = memoryExporter();
    const { client } = fakeClient(sink);

    await underExecuteTool(sink, () =>
      managerCall("book", async () => {
        await client.request(toolsCall("lookup_user"));
        return client.request(toolsCall("book"));
      })
    );

    expect(named(sink, "tools/call lookup_user")).toHaveLength(1);
    expect(named(sink, "tools/call book")).toEqual([]);
  });
});

describe("a call the execute_tool span describes", () => {
  it("sends a caller's own traceparent unchanged, and records no CLIENT span", async () => {
    const sink = memoryExporter();
    const { client, sent } = fakeClient(sink);
    const traceparent =
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    await underExecuteTool(sink, () =>
      managerCall("echo", () =>
        client.request(toolsCall("echo", { traceparent }))
      )
    );

    expect(sent[0].params._meta?.traceparent).toBe(traceparent);
    expect(named(sink, "tools/call echo")).toEqual([]);
  });

  it("is found from inside another agent span the tool opened", async () => {
    const sink = memoryExporter();
    const { client, sent } = fakeClient(sink);
    const tracing = otlpTracing({ exporter: sink, runtime: null });
    const spans = otlpSpans(tracing);
    const tool = spans.start("execute_tool book", {
      "gen_ai.operation.name": "execute_tool"
    });

    await spans.run(tool, () =>
      runInToolSpan(tool, () => {
        const inner = spans.start("invoke_agent helper", {
          "gen_ai.operation.name": "invoke_agent"
        });
        return spans
          .run(inner, () =>
            managerCall("book", () => client.request(toolsCall("book")))
          )
          .finally(() => inner.finish());
      })
    );
    tool.finish();
    await tracing.flush();
    await settle();

    expect(named(sink, "tools/call book")).toEqual([]);
    expect(sent[0].params._meta?.traceparent).toBe(
      `00-${tool.traceId}-${tool.spanId}-01`
    );
  });

  it("sends the span's context on a retry too, and records no CLIENT span", async () => {
    const sink = memoryExporter();
    const sent: unknown[] = [];
    let attempts = 0;
    const fake = {
      async request(message: unknown) {
        sent.push(message);
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error("stale headers"), { code: -32_020 });
        }
        return { content: [] };
      }
    };
    instrumentClient(fake, {
      tracer: resolveMcpTracer({ tracing: { exporter: sink } }, {})!
    });

    const executeTool = await underExecuteTool(sink, () =>
      managerCall("echo", async () => {
        const call = { method: "tools/call", params: { name: "echo" } };
        await fake.request(call).catch(() => {});
        return fake.request(call);
      })
    );

    const traceparent = `00-${executeTool.traceId}-${executeTool.spanId}-01`;
    expect(sent).toMatchObject([
      { params: { _meta: { traceparent } } },
      { params: { _meta: { traceparent } } }
    ]);
    expect(named(sink, "tools/call echo")).toEqual([]);
    expect(executeTool.attributes["cloudflare.mcp.outcome"]).toBe("success");
  });
});

describe("MCP tracing configuration", () => {
  it("resolves one MCP tracing policy for an agent", () => {
    const exporter = memoryExporter();
    class NativeAgent {
      static readonly [DECLARES_TRACING] = true;
      tracing?: { exporter: MemoryExporter };
      storeTools?: boolean;
      mcpTracing?: unknown;
    }
    class PlainAgent {
      mcpTracing?: unknown;
    }

    const native = new NativeAgent();
    const plain = new PlainAgent();

    expect(declaresTracing(native)).toBe(true);
    expect(declaresTracing(plain)).toBe(false);
    // Tracing natively: no OTLP spans from its MCP client either.
    expect(agentMcpTracing(native)).toBe(false);
    // A plain Agent takes the defaults.
    expect(agentMcpTracing(plain)).toBeUndefined();

    native.tracing = { exporter };
    native.storeTools = false;
    // Spans go to its tracing, carrying its content settings and storeTools.
    expect(agentMcpTracing(native)).toMatchObject({ tracing: native.tracing });
    expect(
      (agentMcpTracing(native) as Record<symbol, unknown>)[AGENT_RECORDING]
    ).toEqual({ recording: native.tracing, storeTools: false });

    // An explicit `mcpTracing` wins on any agent, and keeps the agent's
    // tracing as where spans go when it names none.
    native.mcpTracing = { storeResults: false };
    plain.mcpTracing = false;
    expect(agentMcpTracing(native)).toMatchObject({
      storeResults: false,
      tracing: native.tracing
    });
    expect(agentMcpTracing(plain)).toBe(false);
  });

  it("is off without a tracing or an OTLP binding", () => {
    expect(resolveMcpTracer(undefined, {})).toBeUndefined();
    expect(resolveMcpTracer(false, { OTLP: memoryExporter() })).toBeUndefined();
    expect(
      resolveMcpTracer(undefined, { OTLP: memoryExporter() })
    ).toBeDefined();
  });

  it("detects the MCP SDK's own OpenTelemetry instrumentation", () => {
    const key = Symbol.for("opentelemetry.js.api.1");
    const globals = globalThis as Record<symbol, unknown>;
    const previous = globals[key];
    const instrumented = { server: { _instrumentation: {} } };

    try {
      delete globals[key];
      expect(upstreamTraces(instrumented)).toBe(false);

      globals[key] = { trace: {} };
      expect(upstreamTraces(instrumented)).toBe(true);
      expect(upstreamTraces({ server: {} })).toBe(false);
    } finally {
      if (previous === undefined) {
        delete globals[key];
      } else {
        globals[key] = previous;
      }
    }
  });
});
