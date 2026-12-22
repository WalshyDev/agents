import { AIChatAgent } from "@cloudflare/ai-chat";
import { routeAgentRequest } from "agents";
import { createMcpHandler } from "agents/mcp/server";
import type { OTLPSink } from "agents/observability";
import { wrapAISDK } from "agents/observability/ai";
import * as ai from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { createSupportServer } from "./support";

/**
 * The support MCP server. With an `otlp` binding named `OTLP`, every request
 * it serves records an MCP server span: no option needed. Arguments and
 * results are recorded too; `mcpTracing: { storeArguments: false,
 * storeResults: false }` turns them off.
 */
const mcp = createMcpHandler(createSupportServer);

/**
 * A support agent that answers with the MCP server's tools. Its turns,
 * model calls and tool calls are traced through `tracing`, and so are its
 * MCP calls: each tool call's `execute_tool` span gets the MCP attributes,
 * and the server's span for the call nests under it.
 */
export class SupportAgent extends AIChatAgent<Env> {
  tracing = { exporter: otlpOf(this.env) };
  waitForMcpConnections = true;

  async onStart() {
    // Connected once; the agent restores the connection when it wakes.
    await this.addMcpServer("support", this.env.SUPPORT_MCP_URL);
  }

  async onChatMessage() {
    const { streamText } = wrapAISDK(ai, { tracing: this.tracing });
    const workersai = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
        sessionAffinity: this.sessionAffinity
      }),
      instructions:
        "You are a support agent. Use the support tools to look up documentation, projects and tickets, and to open tickets. If a tool says the backend is busy, try once more.",
      messages: await ai.convertToModelMessages(this.messages),
      tools: this.mcp.getAITools(),
      stopWhen: ai.isStepCount(8)
    });

    return result.toUIMessageStreamResponse();
  }
}

/** The `otlp` binding. Older generated `Env` types leave it out. */
function otlpOf(env: Env): OTLPSink {
  return (env as Env & { OTLP: OTLPSink }).OTLP;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcp(request, env, ctx);
    }

    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
