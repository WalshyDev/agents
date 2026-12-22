import { env } from "cloudflare:workers";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer, Server } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { agentMcpTracing } from "../../mcp/client/manager";
import {
  createMcpSdkClient,
  normalizeMcpClientOptions
} from "../../mcp/client/runtime";
import { createMcpHandler } from "../../mcp/server";
import {
  resolveMcpTracer,
  type McpTracingSetting
} from "../../observability/mcp-tracing/recorder";
import { safeUri, scrubText } from "../../observability/mcp-tracing/semconv";
import {
  memoryExporter,
  type MemoryExporter,
  type OTLPTraceRequest,
  type TracingWarning
} from "../../observability/otlp/otlp";

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function loginServer() {
  const server = new McpServer({ name: "s", version: "1" });
  server.registerTool(
    "login",
    { inputSchema: { token: z.string() } },
    async ({ token }) => ({
      content: [{ type: "text" as const, text: `tok ${token}` }]
    })
  );
  return server;
}

/** A traced v2 client, connected in memory to `server`. */
async function client(
  setting: McpTracingSetting | undefined,
  server: McpServer | Server = loginServer(),
  otlp: MemoryExporter = memoryExporter()
) {
  const { client } = createMcpSdkClient(
    { name: "a", version: "1" },
    normalizeMcpClientOptions(),
    undefined,
    undefined,
    { tools() {}, prompts() {}, resources() {} },
    { tracer: resolveMcpTracer(setting, { OTLP: otlp })! }
  );
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

/** Calls `login` through an agent's MCP client and returns what `sink` got. */
async function callAs(agent: object, sink: MemoryExporter) {
  const mcp = await client(agentMcpTracing(agent));
  await mcp.callTool({ name: "login", arguments: { token: "SECRET" } });
  await settle();
  return sink.spans().filter((span) => span.name === "tools/call login");
}

describe("an agent's content settings reach its MCP spans", () => {
  it("when mcpTracing sends them elsewhere", async () => {
    const own = memoryExporter();
    const elsewhere = memoryExporter();
    const agent = {
      tracing: { exporter: own, content: false },
      mcpTracing: { tracing: { exporter: elsewhere } }
    };

    const [call] = await callAs(agent, elsewhere);

    expect(call).toBeDefined();
    expect(JSON.stringify(call)).not.toContain("SECRET");
  });

  it("errors: false when mcpTracing sends them elsewhere", async () => {
    const elsewhere = memoryExporter();
    const agent = {
      tracing: { exporter: memoryExporter(), errors: false },
      mcpTracing: { tracing: { exporter: elsewhere } }
    };
    const failing = new Server(
      { name: "l", version: "1" },
      { capabilities: { tools: {} } }
    );
    failing.setRequestHandler("tools/call", () => {
      throw new Error("rejected SECRET-E");
    });

    const mcp = await client(agentMcpTracing(agent), failing);
    await mcp.callTool({ name: "x", arguments: {} }).catch(() => {});
    await settle();

    const [call] = elsewhere
      .spans()
      .filter((span) => span.name.startsWith("tools/call"));
    expect(call.status.code).toBe(2);
    expect(JSON.stringify(call)).not.toContain("SECRET-E");
  });

  it("storeTools: true doesn't undo content: false or toolCalls: false", async () => {
    for (const setting of [{ content: false }, { toolCalls: false }]) {
      const sink = memoryExporter();
      const agent = {
        tracing: { exporter: sink, ...setting },
        storeTools: true
      };

      const [call] = await callAs(agent, sink);
      expect(JSON.stringify(call)).not.toContain("SECRET");
    }
  });

  it("maxPayloadBytes doesn't turn storeTools: false back on", async () => {
    const sink = memoryExporter();
    const agent = {
      tracing: { exporter: sink },
      storeTools: false,
      mcpTracing: { maxPayloadBytes: 1000 }
    };

    const [call] = await callAs(agent, sink);
    expect(JSON.stringify(call)).not.toContain("SECRET");
  });

  it("storeTools: false means off even with tracing unset", async () => {
    // Spans go to the default OTLP binding; storeTools still holds.
    const otlp = memoryExporter();
    const mcp = await client(
      agentMcpTracing({ storeTools: false }),
      loginServer(),
      otlp
    );
    await mcp.callTool({ name: "login", arguments: { token: "SECRET" } });
    await settle();

    expect(
      otlp.spans().filter((span) => span.name === "tools/call login")
    ).toHaveLength(1);
    expect(JSON.stringify(otlp.spans())).not.toContain("SECRET");
  });

  it("only an explicit storeArguments on mcpTracing overrides them", async () => {
    const sink = memoryExporter();
    const agent = {
      tracing: { exporter: sink, content: false },
      mcpTracing: { storeArguments: true }
    };

    const [call] = await callAs(agent, sink);
    expect(call.attributes["gen_ai.tool.call.arguments"]).toBe(
      JSON.stringify({ token: "SECRET" })
    );
    expect(call.attributes["gen_ai.tool.call.result"]).toBeUndefined();
  });
});

describe("credentials in URIs", () => {
  it.each([
    "postgres://user:p@ss@host/db",
    "postgres://user:pa#ss@host/db",
    "postgres://user:pa?ss@host/db",
    "postgres://user:pa/ss@host/db"
  ])("are never recorded, even in part: %s", (uri) => {
    for (const recorded of [safeUri(uri), scrubText(`failed: ${uri}`)]) {
      expect(recorded).not.toMatch(/user|pa|ss@|p@/);
    }
  });

  it("are dropped from a URI whose password holds a space", () => {
    // Not a valid URI (a space must be `%20`), and free text can't be
    // scrubbed past it; a URI given alone still loses it all.
    expect(safeUri("postgres://user:pa ss@host/db")).toBe("postgres://host/db");
  });

  it("are never recorded from error text, quotes and all", () => {
    const text = scrubText(
      "cannot connect to 'postgres://user:pa'ss@host/db?sslmode=require'"
    );
    expect(text).not.toMatch(/user|pa'ss|sslmode/);
  });

  it("keep the host when there's nothing secret", () => {
    expect(safeUri("https://h.example:8443/x?sig=1")).toBe(
      "https://h.example:8443/x"
    );
    expect(safeUri("file:///ok/report.pdf")).toBe("file:///ok/report.pdf");
  });
});

describe("a long error message", () => {
  it("is cut before it's scrubbed, and never scanned with errors off", async () => {
    const huge = `${"a.".repeat(60_000)}`;
    const failing = () => {
      const server = new Server(
        { name: "l", version: "1" },
        { capabilities: { tools: {} } }
      );
      server.setRequestHandler("tools/call", () => {
        throw new Error(huge);
      });
      return server;
    };

    for (const errors of [true, false]) {
      const sink = memoryExporter();
      const mcp = await client(
        { tracing: { exporter: sink, errors } },
        failing()
      );
      const started = performance.now();
      await mcp.callTool({ name: "x", arguments: {} }).catch(() => {});
      expect(performance.now() - started).toBeLessThan(250);
    }
  });
});

describe("bytes held for a binding", () => {
  function hungSink() {
    const pending: (() => void)[] = [];
    const received: OTLPTraceRequest[] = [];
    return {
      received,
      release: () => pending.splice(0).forEach((resolve) => resolve()),
      sink: {
        ingest(payload: OTLPTraceRequest) {
          received.push(payload);
          return new Promise<Response>((resolve) => {
            pending.push(() => resolve(new Response(null)));
          });
        }
      }
    };
  }

  function call(token: string) {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "login",
        arguments: { token },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "c", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {}
        }
      }
    });
    return new Request("http://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "login"
      },
      body
    });
  }

  const spansIn = (requests: readonly OTLPTraceRequest[]) =>
    requests.flatMap((request) =>
      request.resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans)
      )
    ).length;

  it("are released as batches finish, with no ctx and no flush", async () => {
    const sink = memoryExporter();
    const handler = createMcpHandler(loginServer, {
      mcpTracing: { tracing: { exporter: sink } }
    });
    const big = "x".repeat(60_000);

    for (let index = 0; index < 220; index++) {
      await (await handler.fetch(call(`${index}-${big}`))).text();
      await settle(0);
    }
    await settle();

    expect(sink.spans()).toHaveLength(220);
  });

  it("are capped across requests while the binding doesn't answer", async () => {
    const hung = hungSink();
    const warnings: TracingWarning[] = [];
    const tracing = {
      exporter: hung.sink,
      onError: (warning: TracingWarning) => warnings.push(warning)
    };
    const big = "x".repeat(60_000);

    // Each request has its own handler, tracer and exporters; only the
    // binding is shared, and only it can bound what they hold together.
    for (let index = 0; index < 400; index++) {
      const handler = createMcpHandler(loginServer, {
        mcpTracing: { tracing }
      });
      await (
        await handler(call(`${index}-${big}`), env, {
          waitUntil() {},
          passThroughOnException() {},
          props: {}
        } as unknown as ExecutionContext)
      ).text();
    }
    await settle();

    const sent = spansIn(hung.received);
    expect(sent).toBeLessThan(400);
    expect(sent * 60_000).toBeLessThanOrEqual(13 * 1024 * 1024);
    expect(warnings.some((warning) => warning.name === "spans_dropped")).toBe(
      true
    );

    // Once the binding answers, the bytes are released.
    hung.release();
    await settle();
    const handler = createMcpHandler(loginServer, { mcpTracing: { tracing } });
    await (await handler.fetch(call(`after-${big}`))).text();
    await settle();
    expect(spansIn(hung.received)).toBe(sent + 1);
  });
});

describe("client spans", () => {
  it("record a 401 or 403 from the server as auth_failed", async () => {
    const sink = memoryExporter();
    const mcp = await client({ tracing: { exporter: sink } });
    const refused = Object.assign(new Error("Unauthorized"), {
      name: "SdkHttpError",
      status: 401
    });
    const request = mcp.request.bind(mcp);
    void request;

    // The transport refuses the request as an HTTP client would.
    const transport = (
      mcp as unknown as {
        transport: { send(message: unknown): Promise<void> };
      }
    ).transport;
    transport.send = async () => {
      throw refused;
    };
    await mcp.listTools().catch(() => {});
    await settle();

    const [list] = sink.spans().filter((span) => span.name === "tools/list");
    expect(list.attributes["cloudflare.mcp.outcome"]).toBe("auth_failed");
    expect(list.attributes["http.response.status_code"]).toBe(401);
  });
});

describe("tool names a server reports", () => {
  it("are capped, and an isError answer doesn't prove the tool exists", async () => {
    const sink = memoryExporter();
    const handler = createMcpHandler(
      () => {
        const server = new Server(
          { name: "l", version: "1" },
          { capabilities: { tools: {} } }
        );
        server.setRequestHandler("tools/call", () => ({
          isError: true,
          content: [{ type: "text", text: "no such tool" }]
        }));
        return server;
      },
      { mcpTracing: { tracing: { exporter: sink } } }
    );
    const name = "n".repeat(120_000);
    // A 2025-era request: no `Mcp-Name` header for the SDK to check it by.
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: {} }
    });

    await (
      await handler.fetch(
        new Request("http://example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
          },
          body
        })
      )
    ).text();
    await settle();

    const [span] = sink.spans();
    expect(span.name.slice(0, 40)).toBe("tools/call");
    expect(span.attributes["gen_ai.tool.name"]).toBeUndefined();
  });

  it("are capped on the client too", async () => {
    const sink = memoryExporter();
    const mcp = await client({ tracing: { exporter: sink } });
    await mcp
      .callTool({ name: "m".repeat(5000), arguments: {} })
      .catch(() => {});
    await settle();

    const [span] = sink
      .spans()
      .filter((each) => each.name.startsWith("tools/call"));
    expect(
      String(span.attributes["gen_ai.tool.name"]).length
    ).toBeLessThanOrEqual(256);
    expect(span.name.length).toBeLessThanOrEqual(11 + 256);
  });
});
