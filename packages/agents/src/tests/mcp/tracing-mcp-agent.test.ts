import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext
} from "cloudflare:test";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "../..";
import { traceMcpAuth } from "../../mcp";
import { memoryExporter } from "../../observability/otlp/otlp";
import { TestTracedMcpAgent } from "../agents/mcp";
import worker from "../worker";
import { establishSSEConnection } from "../shared/test-utils";

const BASE_URL = "http://example.com/traced-mcp";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const CALLER_SPAN_ID = "00f067aa0ba902b7";

function post(message: JSONRPCMessage, sessionId?: string) {
  return worker.fetch(
    new Request(BASE_URL, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...(sessionId && { "mcp-session-id": sessionId })
      },
      body: JSON.stringify(message)
    }),
    env,
    createExecutionContext()
  );
}

const INITIALIZE: JSONRPCMessage = {
  jsonrpc: "2.0",
  id: "init-1",
  method: "initialize",
  params: {
    capabilities: {},
    clientInfo: { name: "vscode", version: "1.99.0" },
    protocolVersion: "2025-03-26"
  }
};

async function initialize(): Promise<string> {
  const response = await post(INITIALIZE);
  await response.text();
  const sessionId = response.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();
  return sessionId as string;
}

function agent(name: string) {
  return getAgentByName(env.TestTracedMcpAgent, name);
}

/**
 * The spans of the agent named `name` once one named `spanName` has been
 * exported. A span ends after its response is written, so it can arrive a
 * moment after the response is read.
 */
async function spansOnce(name: string, spanName: string) {
  return vi.waitFor(
    async () => {
      const spans = await (await agent(name)).getTraceSpans();
      expect(spans.map((span) => span.name)).toContain(spanName);
      return spans;
    },
    { timeout: 3000, interval: 20 }
  );
}

describe("McpAgent tracing", () => {
  it("records SERVER spans with the session, client and payloads", async () => {
    const sessionId = await initialize();

    const response = await post(
      {
        jsonrpc: "2.0",
        id: "call-1",
        method: "tools/call",
        params: {
          name: "echo",
          arguments: { text: "hello" },
          _meta: { traceparent: `00-${TRACE_ID}-${CALLER_SPAN_ID}-01` }
        }
      },
      sessionId
    );
    expect(await response.text()).toContain("hello");

    const spans = await spansOnce(
      `streamable-http:${sessionId}`,
      "tools/call echo"
    );
    const call = spans.find((span) => span.name === "tools/call echo");
    expect(spans.map((span) => span.name)).toContain("initialize");
    expect(call?.kind).toBe(2);
    expect(call?.traceId).toBe(TRACE_ID);
    expect(call?.parentSpanId).toBe(CALLER_SPAN_ID);
    expect(call?.attributes).toMatchObject({
      "mcp.method.name": "tools/call",
      "mcp.session.id": sessionId,
      "mcp.protocol.version": "2025-03-26",
      "gen_ai.tool.name": "echo",
      "cloudflare.mcp.client.name": "vscode",
      "cloudflare.mcp.client.version": "1.99.0",
      "cloudflare.mcp.server.name": "traced",
      "cloudflare.mcp.outcome": "success",
      "gen_ai.tool.call.arguments": JSON.stringify({ text: "hello" }),
      "network.protocol.name": "http"
    });
  });

  it("exports the span of a long tool call when it ends", async () => {
    const sessionId = await initialize();

    const response = await post(
      {
        jsonrpc: "2.0",
        id: "slow-1",
        method: "tools/call",
        params: { name: "slow", arguments: { ms: 1500 } }
      },
      sessionId
    );
    expect(await response.text()).toContain("waited 1500ms");

    const call = (
      await spansOnce(`streamable-http:${sessionId}`, "tools/call slow")
    ).find((span) => span.name === "tools/call slow");
    expect(call!.endMs - call!.startMs).toBeGreaterThanOrEqual(1400);
    expect(call!.attributes["cloudflare.mcp.outcome"]).toBe("success");
  });

  it("records the session's client after a restart, without the replayed initialize", async () => {
    const sessionId = await initialize();
    const name = `streamable-http:${sessionId}`;
    await spansOnce(name, "initialize");

    await (await agent(name)).crashForTest().catch(() => {});

    const response = await post(
      {
        jsonrpc: "2.0",
        id: "after-restart",
        method: "tools/call",
        params: { name: "echo", arguments: { text: "back" } }
      },
      sessionId
    );
    expect(await response.text()).toContain("back");

    const spans = await spansOnce(name, "tools/call echo");
    const echo = spans.find((span) => span.name === "tools/call echo");
    expect(spans.filter((span) => span.name === "initialize")).toHaveLength(1);
    expect(echo?.attributes).toMatchObject({
      "cloudflare.mcp.client.name": "vscode",
      "mcp.session.id": sessionId
    });
  });

  it("records spans for the SSE transport", async () => {
    const ctx = createExecutionContext();
    const { sessionId, reader } = await establishSSEConnection(
      ctx,
      "http://example.com/traced-sse"
    );
    const send = (message: JSONRPCMessage) =>
      worker.fetch(
        new Request(
          `http://example.com/traced-sse/message?sessionId=${sessionId}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(message)
          }
        ),
        env,
        ctx
      );

    await send(INITIALIZE);
    await send({
      jsonrpc: "2.0",
      id: "sse-call",
      method: "tools/call",
      params: { name: "echo", arguments: { text: "over sse" } }
    });

    const spans = await spansOnce(`sse:${sessionId}`, "tools/call echo");
    await reader.cancel();
    const echo = spans.find((span) => span.name === "tools/call echo");
    expect(echo?.attributes).toMatchObject({
      "mcp.session.id": sessionId,
      "cloudflare.mcp.client.name": "vscode",
      "cloudflare.mcp.outcome": "success",
      "network.protocol.name": "http"
    });
  });

  it("records spans for the RPC transport without network attributes", async () => {
    const session = crypto.randomUUID();
    const call = (message: unknown) =>
      worker.fetch(
        new Request(`http://example.com/rpc-traced-mcp?session=${session}`, {
          method: "POST",
          body: JSON.stringify(message)
        }),
        env,
        createExecutionContext()
      );

    await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "agent", version: "0.0.1" },
        protocolVersion: "2025-06-18"
      }
    });
    await call({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "rpc" } }
    });

    const spans = await spansOnce(`rpc:${session}`, "tools/call echo");
    const echo = spans.find((span) => span.name === "tools/call echo");
    expect(echo?.attributes).toMatchObject({
      "mcp.session.id": session,
      "cloudflare.mcp.client.name": "agent"
    });
    expect(echo?.attributes["network.protocol.name"]).toBeUndefined();
  });
});

describe("traceMcpAuth with McpAgent.serve", () => {
  const spans = memoryExporter();
  const mcp = TestTracedMcpAgent.serve("/traced-mcp", {
    binding: "TestTracedMcpAgent"
  });
  const guarded = traceMcpAuth(
    {
      fetch(request: Request, bindings: typeof env, ctx: ExecutionContext) {
        if (!request.headers.get("authorization")) {
          return new Response("Unauthorized", { status: 401 });
        }
        return mcp.fetch(request, bindings, ctx);
      }
    },
    { route: "/traced-mcp", mcpTracing: { tracing: { exporter: spans } } }
  );
  const request = (authorized: boolean) => {
    const body = JSON.stringify(INITIALIZE);
    return new Request(BASE_URL, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "Content-Length": String(body.length),
        ...(authorized && { Authorization: "Bearer token" })
      },
      body
    });
  };

  it("records a refusal, and leaves a request McpAgent served to it", async () => {
    const refusedCtx = createExecutionContext();
    const refused = await guarded.fetch(request(false), env, refusedCtx);
    await waitOnExecutionContext(refusedCtx);

    const servedCtx = createExecutionContext();
    const served = await guarded.fetch(request(true), env, servedCtx);
    await served.text();
    await waitOnExecutionContext(servedCtx);

    expect(refused.status).toBe(401);
    expect(served.status).toBe(200);
    expect(spans.spans().map((span) => span.attributes)).toMatchObject([
      {
        "mcp.method.name": "initialize",
        "cloudflare.mcp.outcome": "auth_failed",
        "cloudflare.mcp.client.name": "vscode"
      }
    ]);
  });
});
