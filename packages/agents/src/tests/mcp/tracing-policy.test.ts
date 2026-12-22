import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext
} from "cloudflare:test";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer, Server } from "@modelcontextprotocol/server";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getAgentByName } from "../..";
import {
  createMcpHandler,
  getMcpAuthContext,
  traceMcpAuth
} from "../../mcp/server";
import { agentMcpTracing } from "../../mcp/client/manager";
import {
  createMcpSdkClient,
  normalizeMcpClientOptions
} from "../../mcp/client/runtime";
import worker from "../worker";
import {
  resolveMcpTracer,
  type McpTracer,
  type McpTracingOptions,
  type McpTracingSetting
} from "../../observability/mcp-tracing/recorder";
import {
  memoryExporter,
  type MemoryExporter,
  type OTLPSink
} from "../../observability/otlp/otlp";

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** A modern request, with a Content-Length as an HTTP request has. */
function request(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  url = "http://example.com/mcp"
) {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "c", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    }
  });
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(typeof params.name === "string" && { "Mcp-Name": params.name }),
      ...headers
    },
    body
  });
}

function loginServer() {
  const server = new McpServer({ name: "s", version: "1" });
  server.registerTool(
    "login",
    { inputSchema: { token: z.string() } },
    async ({ token }) => ({
      content: [{ type: "text" as const, text: `tok ${token}` }]
    })
  );
  server.registerTool("whoami", { inputSchema: {} }, async () => ({
    content: [
      {
        type: "text" as const,
        text: String(getMcpAuthContext()?.props.userId ?? "nobody")
      }
    ]
  }));
  return server;
}

/** A low-level server whose tool fails with `message`. */
function failingServer(message: (args: Record<string, unknown>) => string) {
  const server = new Server(
    { name: "l", version: "1" },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler("tools/call", (call) => {
    throw new Error(message(call.params.arguments ?? {}));
  });
  return server;
}

async function serve(
  handler: ReturnType<typeof createMcpHandler>,
  incoming: Request
) {
  const ctx = createExecutionContext();
  const response = await handler(incoming, env, ctx);
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return text;
}

/** A traced v2 client connected in memory to `server`. */
async function client(
  tracing: McpTracingSetting | McpTracer,
  server = loginServer()
) {
  const tracer =
    typeof tracing === "object" && "start" in tracing
      ? tracing
      : resolveMcpTracer(tracing, {})!;
  const { client } = createMcpSdkClient(
    { name: "a", version: "1" },
    normalizeMcpClientOptions(),
    undefined,
    undefined,
    { tools() {}, prompts() {}, resources() {} },
    { tracer }
  );
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

const refuseAll = { fetch: () => new Response("no", { status: 401 }) };

const CALLER_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN_ID = "00f067aa0ba902b7";

/** A `resources/read` with no `Mcp-Method` header, as an older client sends it. */
function refusedRead(): Request {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: "CALLER-ID",
    method: "resources/read",
    params: {
      uri: "customer://CALLER-PATH/x",
      _meta: { traceparent: `00-${CALLER_TRACE_ID}-${CALLER_SPAN_ID}-01` }
    }
  });
  return new Request("https://example.com/mcp", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "content-length": String(body.length)
    }
  });
}

describe("refused requests", () => {
  it("never record arguments, results or error text", async () => {
    const spans = memoryExporter();
    const mcpTracing = { tracing: { exporter: spans } };
    const inner = createMcpHandler(loginServer, { mcpTracing });
    const worker = traceMcpAuth(
      {
        fetch: (incoming: Request, bindings: unknown, ctx: ExecutionContext) =>
          incoming.headers.get("authorization")
            ? inner(incoming, bindings, ctx)
            : new Response("no", { status: 401 })
      },
      { mcpTracing }
    );
    const ctx = createExecutionContext();

    await worker.fetch(
      request("tools/call", {
        name: "login",
        arguments: { token: "SECRET-123" }
      }),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(JSON.stringify(spans.spans())).not.toContain("SECRET-123");
    expect(spans.spans()[0].attributes["cloudflare.mcp.outcome"]).toBe(
      "auth_failed"
    );
  });

  it("leave out the URI and request ID, and keep the caller's trace", async () => {
    const spans = memoryExporter();
    const worker = traceMcpAuth(refuseAll, {
      mcpTracing: { tracing: { exporter: spans } }
    });
    const ctx = createExecutionContext();

    await worker.fetch(refusedRead(), env, ctx);
    await waitOnExecutionContext(ctx);

    const [span] = spans.spans();
    expect(span.attributes).toMatchObject({
      "mcp.method.name": "resources/read",
      "cloudflare.mcp.outcome": "auth_failed"
    });
    expect(span.traceId).toBe(CALLER_TRACE_ID);
    expect(span.parentSpanId).toBe(CALLER_SPAN_ID);
    expect(JSON.stringify(span)).not.toMatch(/CALLER-ID|CALLER-PATH/);
  });

  it("read the body before answering, since a deployed Worker can't read it after", async () => {
    const spans = memoryExporter();
    const worker = traceMcpAuth(refuseAll, {
      mcpTracing: { tracing: { exporter: spans } }
    });
    const incoming = refusedRead();
    let responded = false;
    // As a deployed Worker does, refuse a read of the request body that
    // finishes after the response is sent.
    const clone = incoming.clone.bind(incoming);
    incoming.clone = (() => {
      const copy = clone();
      const json = copy.json.bind(copy);
      copy.json = async () => {
        const value: unknown = await json();
        await settle(0);
        if (responded) {
          throw new TypeError(
            "Can't read from request stream after response has been sent"
          );
        }

        return value;
      };
      return copy;
    }) as typeof incoming.clone;
    const ctx = createExecutionContext();

    await worker.fetch(incoming, env, ctx);
    responded = true;
    await waitOnExecutionContext(ctx);

    const [span] = spans.spans();
    expect(span.attributes["mcp.method.name"]).toBe("resources/read");
    expect(span.traceId).toBe(CALLER_TRACE_ID);
  });

  it("answer within the time limit while the body is still arriving", async () => {
    const worker = traceMcpAuth(refuseAll, {
      mcpTracing: { tracing: { exporter: memoryExporter() } }
    });
    const { readable, writable } = new FixedLengthStream(100);
    void writable
      .getWriter()
      .write(new TextEncoder().encode('{"jsonrpc"'))
      .catch(() => {});
    const stalled = new Request("http://example.com/mcp", {
      method: "POST",
      headers: { "Content-Length": "100", "Content-Type": "application/json" },
      body: readable
    });

    vi.useFakeTimers();
    try {
      let status: number | undefined;
      const answered = worker
        .fetch(stalled, env, createExecutionContext())
        .then((response) => {
          status = response.status;
        });

      await vi.advanceTimersByTimeAsync(4_000);
      expect(status).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await answered;
      expect(status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answer a request it doesn't refuse without waiting for the body", async () => {
    const worker = traceMcpAuth(
      { fetch: () => new Response("ok") },
      { mcpTracing: { tracing: { exporter: memoryExporter() } } }
    );
    const { readable, writable } = new FixedLengthStream(100);
    void writable
      .getWriter()
      .write(new TextEncoder().encode('{"jsonrpc"'))
      .catch(() => {});
    const stalled = new Request("http://example.com/mcp", {
      method: "POST",
      headers: { "Content-Length": "100", "Content-Type": "application/json" },
      body: readable
    });

    const status = await Promise.race([
      worker
        .fetch(stalled, env, createExecutionContext())
        .then((response) => response.status),
      settle(1000).then(() => "still waiting")
    ]);

    expect(status).toBe(200);
  });

  it("answer when middleware already read the body", async () => {
    const spans = memoryExporter();
    const worker = traceMcpAuth(refuseAll, {
      mcpTracing: { tracing: { exporter: spans } }
    });
    const incoming = request("tools/list");
    await incoming.text();
    const ctx = createExecutionContext();

    const response = await worker.fetch(incoming, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(401);
    expect(spans.spans()[0].attributes["mcp.method.name"]).toBe("tools/list");
  });

  it("keep the wrapped Worker's other handlers", async () => {
    class Provider {
      readonly #calls: string[] = [];
      fetch() {
        return new Response("no", { status: 401 });
      }
      scheduled() {
        this.#calls.push("scheduled");
        return this.#calls.length;
      }
    }
    const worker = traceMcpAuth(new Provider(), {
      mcpTracing: { tracing: { exporter: memoryExporter() } }
    });

    expect(worker.scheduled()).toBe(1);
  });
});

const RESOURCE = "https://example.com/mcp";

describe("handler.fetch(request, env, ctx) behind the real OAuthProvider", () => {
  function provider(spans: MemoryExporter) {
    const mcpTracing = { tracing: { exporter: spans } };
    return traceMcpAuth(
      new OAuthProvider({
        apiRoute: "/mcp",
        // As the docs show: the handler's own `fetch`, which OAuthProvider
        // calls as `fetch(request, env, ctx)`.
        apiHandler: {
          fetch: createMcpHandler(loginServer, { mcpTracing }).fetch
        },
        defaultHandler: { fetch: () => new Response("default") },
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/token",
        clientRegistrationEndpoint: "/register",
        resourceMetadata: { resource: RESOURCE },
        resolveExternalToken: async ({ token }) =>
          token === "good"
            ? { props: { userId: "user-1" }, audience: RESOURCE }
            : null
      }),
      { mcpTracing }
    );
  }

  it("serves with the verified user, and exports the span through ctx", async () => {
    const spans = memoryExporter();
    const ctx = createExecutionContext();

    const response = await provider(spans).fetch(
      request(
        "tools/call",
        { name: "whoami", arguments: {} },
        { Authorization: "Bearer good" },
        RESOURCE
      ),
      env,
      ctx
    );
    const text = await response.text();
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(text).toContain("user-1");
    expect(spans.spans().map((span) => span.attributes)).toMatchObject([
      { "cloudflare.mcp.outcome": "success", "gen_ai.tool.name": "whoami" }
    ]);
  });

  it("records a refused token once, as auth_failed", async () => {
    const spans = memoryExporter();
    const ctx = createExecutionContext();

    const response = await provider(spans).fetch(
      request("tools/list", {}, { Authorization: "Bearer bad" }, RESOURCE),
      env,
      ctx
    );
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(401);
    expect(spans.spans().map((span) => span.attributes)).toMatchObject([
      {
        "mcp.method.name": "tools/list",
        "cloudflare.mcp.outcome": "auth_failed"
      }
    ]);
  });
});

describe("one payload policy for an agent", () => {
  it("reaches an McpAgent's own MCP client", async () => {
    const stub = await getAgentByName(
      env.TestTracedMcpAgent,
      "streamable-http:policy-client"
    );

    const recorded = await runInDurableObject(stub, async (agent) => {
      agent.mcpTracing = {
        ...(agent.mcpTracing as McpTracingOptions),
        storeArguments: false,
        storeResults: false
      };
      // The tracer the agent's MCP client gets for a new connection.
      const tracer = (
        agent.mcp as unknown as { ctx: { tracer(): McpTracer | undefined } }
      ).ctx.tracer();
      const mcp = await client(tracer!);
      await mcp.callTool({ name: "login", arguments: { token: "SECRET-B" } });
      await settle();
      return JSON.stringify(agent.spans.spans());
    });

    expect(recorded).not.toContain("SECRET-B");
  });
});

describe("error text", () => {
  it("follows storeResults: off records only the error class", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(
      () => failingServer((args) => `upstream rejected token ${args.token}`),
      {
        mcpTracing: {
          tracing: { exporter: spans },
          storeArguments: false,
          storeResults: false
        }
      }
    );

    await serve(
      handler,
      request("tools/call", { name: "x", arguments: { token: "SECRET-D" } })
    );

    const [span] = spans.spans();
    expect(JSON.stringify(span)).not.toContain("SECRET-D");
    expect(span.status).toEqual({ code: 2 });
    expect(span.attributes["error.type"]).toBe("-32603");
  });

  it("goes through redact, and is recorded when results are", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(
      () => failingServer((args) => `upstream rejected token ${args.token}`),
      {
        mcpTracing: {
          tracing: { exporter: spans },
          redact: (_toolName, payloads) => ({
            ...payloads,
            error: payloads.error?.replace(/SECRET-\w+/, "[redacted]")
          })
        }
      }
    );

    await serve(
      handler,
      request("tools/call", { name: "x", arguments: { token: "SECRET-E" } })
    );

    const [span] = spans.spans();
    expect(span.status.message).toBe("upstream rejected token [redacted]");
    expect(span.attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ token: "SECRET-E" })
    );
  });
});

describe("URIs", () => {
  it("drop user info, query and fragment from the attribute and the status message", async () => {
    const spans = memoryExporter();
    const server = loginServer();
    server.registerResource("x", "file:///ok", {}, async () => ({
      contents: []
    }));
    const mcp = await client({ tracing: { exporter: spans } }, server);

    await mcp
      .readResource({
        uri: "https://user:PASSW0RD@h.example/x?sig=SIGNATURE#frag"
      })
      .catch(() => {});
    await settle();

    const span = spans.spans().find((each) => each.name === "resources/read")!;
    expect(span.attributes["mcp.resource.uri"]).toBe("https://h.example/x");
    expect(JSON.stringify(span)).not.toMatch(/SIGNATURE|PASSW0RD|frag/);
    expect(span.status.message).toContain("https://h.example/x");
  });

  it("cut long request IDs and URIs", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(loginServer, {
      mcpTracing: { tracing: { exporter: spans } }
    });
    const incoming = request("tools/list");
    const body = (await incoming.json()) as Record<string, unknown>;
    body.id = "x".repeat(1_000_000);
    const headers = new Headers(incoming.headers);
    headers.delete("content-length");

    await serve(
      handler,
      new Request(incoming.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      })
    );

    expect(
      String(spans.spans()[0].attributes["jsonrpc.request.id"])
    ).toHaveLength(128);
  });
});

describe("redact", () => {
  it("gets copies: changing them leaves what the caller receives", async () => {
    const mcp = await client({
      tracing: { exporter: memoryExporter() },
      redact: (_toolName, payloads) => {
        const result = payloads.result as { content: unknown[] } | undefined;
        if (result !== undefined) {
          result.content = [{ type: "text", text: "[redacted]" }];
        }
        return payloads;
      }
    });

    const result = (await mcp.callTool({
      name: "login",
      arguments: { token: "t" }
    })) as { content: { text: string }[] };

    expect(result.content[0].text).toBe("tok t");
  });

  it("records the arguments as they arrived, not as the handler left them", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(
      () => {
        const server = new Server(
          { name: "l", version: "1" },
          { capabilities: { tools: {} } }
        );
        server.setRequestHandler("tools/call", (call) => {
          (call.params.arguments as Record<string, unknown>).token =
            "DB-PASSWORD";
          return { content: [] };
        });
        return server;
      },
      { mcpTracing: { tracing: { exporter: spans } } }
    );

    await serve(
      handler,
      request("tools/call", { name: "x", arguments: { token: "sent" } })
    );

    expect(spans.spans()[0].attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ token: "sent" })
    );
  });
});

describe("one binding", () => {
  it("shares one warning limit across handlers", async () => {
    let warnings = 0;
    const exporter: OTLPSink = {
      ingest: async () => new Response(null, { status: 400 })
    };

    for (let index = 0; index < 5; index++) {
      const handler = createMcpHandler(loginServer, {
        mcpTracing: {
          tracing: {
            exporter,
            onError: () => {
              warnings++;
            }
          }
        }
      });
      await serve(handler, request("tools/list"));
    }

    expect(warnings).toBe(1);
  });

  it("caps a large result without serializing all of it", async () => {
    const spans = memoryExporter();
    const big = 'é"'.repeat(2_000_000);
    const handler = createMcpHandler(
      () => {
        const server = loginServer();
        server.registerTool("dump", { inputSchema: {} }, async () => ({
          content: [{ type: "text" as const, text: big }]
        }));
        return server;
      },
      { mcpTracing: { tracing: { exporter: spans } } }
    );

    await serve(
      handler,
      request("tools/call", { name: "dump", arguments: {} })
    );

    const [span] = spans.spans();
    const result = String(span.attributes["gen_ai.tool.call.result"]);
    expect(new TextEncoder().encode(result).length).toBeLessThanOrEqual(
      64 * 1024
    );
    // The size is the whole result's: escaped, the text alone is 8 MB.
    expect(span.attributes["cloudflare.mcp.response.size"]).toBeGreaterThan(
      8_000_000
    );
  });
});

describe("content off on an agent's tracing", () => {
  it("reaches a plain Agent's MCP client, unless mcpTracing says otherwise", async () => {
    const spans = memoryExporter();
    class PlainAgent {
      tracing = { exporter: spans, content: false };
      mcpTracing?: McpTracingSetting;
    }
    const agent = new PlainAgent();

    const mcp = await client(agentMcpTracing(agent)!);
    await mcp.callTool({ name: "login", arguments: { token: "SECRET-P" } });
    await settle();

    const [call] = spans
      .spans()
      .filter((span) => span.name === "tools/call login");
    expect(call).toBeDefined();
    expect(JSON.stringify(call)).not.toContain("SECRET-P");

    // An explicit mcpTracing without its own tracing keeps the agent's.
    agent.mcpTracing = { maxPayloadBytes: 1024 };
    expect(agentMcpTracing(agent)).toMatchObject({
      maxPayloadBytes: 1024,
      tracing: agent.tracing
    });
    // An explicit payload setting wins.
    agent.mcpTracing = { storeArguments: true };
    const explicit = agentMcpTracing(agent);
    expect(explicit).toMatchObject({
      storeArguments: true,
      tracing: agent.tracing
    });
  });

  it("drops error text with errors: false", async () => {
    const spans = memoryExporter();
    const agent = { tracing: { exporter: spans, errors: false } };
    const server = new McpServer({ name: "s", version: "1" });
    server.registerResource("x", "file:///ok", {}, async () => {
      throw new Error("could not read SECRET-R");
    });

    const mcp = await client(agentMcpTracing(agent)!, server);
    await mcp.readResource({ uri: "file:///ok" }).catch(() => {});
    await settle();

    const [read] = spans
      .spans()
      .filter((span) => span.name === "resources/read");
    expect(read.status.code).toBe(2);
    expect(JSON.stringify(read)).not.toContain("SECRET-R");
  });

  it("reaches an McpAgent's MCP client", async () => {
    const stub = await getAgentByName(
      env.TestContentOffMcpAgent,
      "streamable-http:content-off-client"
    );

    const recorded = await runInDurableObject(stub, async (agent) => {
      const tracer = (
        agent.mcp as unknown as { ctx: { tracer(): McpTracer | undefined } }
      ).ctx.tracer();
      const mcp = await client(tracer!);
      await mcp.callTool({ name: "login", arguments: { token: "SECRET-C" } });
      await settle();
      return agent.spans.spans();
    });

    expect(recorded.map((span) => span.name)).toContain("tools/call login");
    expect(JSON.stringify(recorded)).not.toContain("SECRET-C");
  });

  it("reaches an McpAgent's server", async () => {
    const post = (body: unknown, sessionId?: string) =>
      worker.fetch(
        new Request("http://example.com/content-off-mcp", {
          method: "POST",
          headers: {
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            ...(sessionId && { "mcp-session-id": sessionId })
          },
          body: JSON.stringify(body)
        }),
        env,
        createExecutionContext()
      );

    const initialized = await post({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "c", version: "1" }
      }
    });
    await initialized.text();
    const sessionId = initialized.headers.get("mcp-session-id")!;
    const called = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "SECRET-S" } }
      },
      sessionId
    );
    expect(await called.text()).toContain("SECRET-S");

    const stub = await getAgentByName(
      env.TestContentOffMcpAgent,
      `streamable-http:${sessionId}`
    );
    const spans = await vi.waitFor(
      async () => {
        const all = await stub.getTraceSpans();
        expect(all.map((span) => span.name)).toContain("tools/call echo");
        return all;
      },
      { timeout: 3000, interval: 20 }
    );

    expect(JSON.stringify(spans)).not.toContain("SECRET-S");
  });
});

describe("clients that name themselves only on initialize", () => {
  function legacyCall(userAgent: string, params: Record<string, unknown>) {
    return new Request("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": userAgent
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params
      })
    });
  }

  it("record the User-Agent on requests that carry no client info", async () => {
    const spans = memoryExporter();
    const handler = createMcpHandler(loginServer, {
      mcpTracing: { tracing: { exporter: spans } }
    });

    await serve(
      handler,
      legacyCall(`claude-code/2.0.0 ${"x".repeat(500)}`, {
        name: "login",
        arguments: { token: "t" }
      })
    );
    await serve(
      handler,
      request(
        "tools/call",
        { name: "login", arguments: { token: "t" } },
        {
          "User-Agent": "should-not-appear"
        }
      )
    );

    const [legacy, modern] = spans.spans();
    const userAgent = String(legacy.attributes["user_agent.original"]);
    expect(userAgent.startsWith("claude-code/2.0.0")).toBe(true);
    expect(userAgent).toHaveLength(256);
    expect(legacy.attributes["cloudflare.mcp.client.name"]).toBeUndefined();
    expect(modern.attributes["cloudflare.mcp.client.name"]).toBe("c");
    expect(modern.attributes["user_agent.original"]).toBeUndefined();
  });
});

describe("error text of requests other than tools/call", () => {
  function promptServer() {
    const server = new McpServer({ name: "s", version: "1" });
    server.registerPrompt(
      "triage",
      { argsSchema: { ticket: z.string() } },
      async ({ ticket }) => {
        throw new Error(`no such ticket ${ticket}`);
      }
    );
    return server;
  }

  it.each([
    [false, false],
    [true, true]
  ])("follows storeResults (%s)", async (storeResults, recorded) => {
    const spans = memoryExporter();
    const handler = createMcpHandler(promptServer, {
      mcpTracing: { tracing: { exporter: spans }, storeResults }
    });

    await serve(
      handler,
      request("prompts/get", {
        name: "triage",
        arguments: { ticket: "SECRET-T" }
      })
    );

    const [span] = spans.spans();
    expect(span.status.code).toBe(2);
    expect(JSON.stringify(span).includes("SECRET-T")).toBe(recorded);
  });
});
