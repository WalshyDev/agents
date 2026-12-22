/**
 * A slow OTLP sink reached through a real binding, and routes that trace
 * through it, for tests of concurrent requests. A binding call is I/O of the
 * request that makes it: the runtime cancels it when that request ends,
 * which is what a shared exporter got wrong.
 */
import { exports, WorkerEntrypoint } from "cloudflare:workers";
import { McpServer as V1McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { McpAgent } from "../mcp/index.ts";
import { createMcpHandler } from "../mcp/server/index.ts";
import type { OTLPTraceRequest } from "../observability/otlp/otlp.ts";
import { otlpTracing } from "../observability/otlp/tracing.ts";

/** What the slow sink has received: one tag per span. */
const received: string[] = [];

/** Takes 200 ms to accept each batch, as a busy collector might. */
export class SlowOtlp extends WorkerEntrypoint {
  async ingest(payload: OTLPTraceRequest): Promise<Response> {
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const resource of payload.resourceSpans) {
      for (const scope of resource.scopeSpans) {
        for (const span of scope.spans) {
          received.push(tagOf(span.attributes) ?? span.name);
        }
      }
    }
    return new Response(null);
  }
}

/** An agent span's `test.tag`, or the `tag` argument of a tool call. */
function tagOf(
  attributes: OTLPTraceRequest["resourceSpans"][number]["scopeSpans"][number]["spans"][number]["attributes"]
): string | undefined {
  for (const { key, value } of attributes) {
    if (!("stringValue" in value)) continue;

    if (key === "test.tag") {
      return value.stringValue;
    }

    if (key === "gen_ai.tool.call.arguments") {
      return (JSON.parse(value.stringValue) as { tag?: string }).tag;
    }
  }

  return undefined;
}

/** The slow sink, called from whichever request records. */
const sink = {
  ingest: (payload: OTLPTraceRequest) =>
    (
      exports as unknown as {
        SlowOtlp: { ingest(payload: OTLPTraceRequest): Promise<Response> };
      }
    ).SlowOtlp.ingest(payload)
};

/** A server whose spans carry the caller's tag, read from the arguments. */
function taggedServer() {
  const server = new McpServer({ name: "burst", version: "1.0.0" });
  server.registerTool(
    "echo",
    { inputSchema: { tag: z.string() } },
    async ({ tag }) => ({ content: [{ type: "text" as const, text: tag }] })
  );
  return server;
}

const mcp = createMcpHandler(taggedServer, {
  route: "/tracing-burst/mcp",
  mcpTracing: { tracing: { exporter: sink } }
});

/** Agent tracing shared by every request, as a module-level tracing is. */
const agentTracing = otlpTracing({ exporter: sink, runtime: null });

/** An McpAgent tracing through the slow sink: many of them share the isolate. */
export class BurstMcpAgent extends McpAgent<Cloudflare.Env> {
  server = new V1McpServer({ name: "burst-agent", version: "1.0.0" });
  mcpTracing = { tracing: { exporter: sink } };

  async init() {
    this.server.registerTool(
      "echo",
      { inputSchema: { tag: z.string() } },
      async ({ tag }) => ({ content: [{ type: "text", text: tag }] })
    );
  }
}

export async function handleTracingBurst(
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);

  switch (url.pathname) {
    case "/tracing-burst/stats":
      return Response.json(received);
    case "/tracing-burst/reset":
      received.length = 0;
      return new Response(null);
    case "/tracing-burst/mcp":
      return url.searchParams.has("noctx")
        ? mcp.fetch(request)
        : mcp(request, env, ctx);
    case "/tracing-burst/agent": {
      const tag = url.searchParams.get("tag") ?? "untagged";
      await agentTracing.tracer.withSpan(
        "execute_tool echo",
        { "gen_ai.operation.name": "execute_tool", "test.tag": tag },
        async () => {}
      );
      ctx.waitUntil(agentTracing.flush());
      return new Response("ok");
    }
    case "/tracing-burst/agent-mcp":
      return BurstMcpAgent.serve("/tracing-burst/agent-mcp", {
        binding: "BurstMcpAgent"
      }).fetch(request, env, ctx);
    default:
      return new Response("Not found", { status: 404 });
  }
}
