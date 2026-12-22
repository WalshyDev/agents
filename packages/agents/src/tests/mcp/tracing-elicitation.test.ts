import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import {
  acceptedContent,
  inputRequired,
  McpServer
} from "@modelcontextprotocol/server";
import { http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { createMcpHandler } from "../../mcp";
import { memoryExporter, otlpTracing } from "../../observability";
import { wrapTools } from "../../observability/ai/wrapper/tools";
import { withMcpHarness } from "../shared/mcp-harness";

type Tools = Record<
  string,
  { execute: (...args: unknown[]) => Promise<unknown> }
>;

const msw = setupServer();
beforeAll(() => msw.listen({ onUnhandledRequest: "error" }));
afterEach(() => msw.resetHandlers());
afterAll(() => msw.close());

/** `book` asks who to book for; `lookup_user` answers it. */
function bookingServer() {
  const server = new McpServer({ name: "booking", version: "1.0.0" });
  server.registerTool(
    "lookup_user",
    { inputSchema: z.object({}) },
    async () => ({ content: [{ type: "text" as const, text: "ada" }] })
  );
  server.registerTool(
    "book",
    { inputSchema: z.object({}) },
    async (_args, ctx) => {
      if (!acceptedContent(ctx.mcpReq.inputResponses, "who")) {
        return inputRequired({
          inputRequests: {
            who: inputRequired.elicit({
              message: "Who is this for?",
              requestedSchema: {
                type: "object",
                properties: { who: { type: "string" } },
                required: ["who"]
              }
            })
          }
        });
      }

      return { content: [{ type: "text" as const, text: "booked" }] };
    }
  );
  return server;
}

it("records an MCP call an elicitation handler makes while the tool's first call is open", () =>
  withMcpHarness(async (harness) => {
    const sink = memoryExporter();
    const handler = createMcpHandler(() => bookingServer());
    const sent: { tool: string; traceparent?: string }[] = [];
    msw.use(
      http.all("https://mcp.example.com/mcp", async ({ request }) => {
        const body = (await request
          .clone()
          .json()
          .catch(() => ({}))) as {
          method?: string;
          params?: { name: string; _meta?: { traceparent?: string } };
        };
        if (body.method === "tools/call" && body.params) {
          sent.push({
            tool: body.params.name,
            traceparent: body.params._meta?.traceparent
          });
        }

        return handler(
          request as unknown as Request,
          env,
          createExecutionContext()
        );
      })
    );

    const manager = harness.createManager({
      mcpTracing: { tracing: { exporter: sink } }
    });
    manager.configureElicitationHandlers({
      form: async () => {
        const result = (await manager.callTool({
          serverId: "booking",
          name: "lookup_user",
          arguments: {}
        })) as { content: { text: string }[] };
        return { action: "accept", content: { who: result.content[0].text } };
      }
    });
    await manager.registerServer("booking", {
      url: "https://mcp.example.com/mcp",
      name: "booking",
      callbackUrl: "http://localhost:3000/callback",
      client: {},
      transport: { type: "streamable-http" }
    });
    expect(await manager.connectAndDiscover("booking")).toMatchObject({
      state: "ready"
    });

    const tracing = otlpTracing({ exporter: sink, runtime: null });
    const tools = wrapTools(
      tracing.tracer,
      {
        book: {
          execute: () =>
            manager.callTool({
              serverId: "booking",
              name: "book",
              arguments: {}
            })
        }
      },
      false,
      {}
    ) as Tools;
    await tools.book.execute({}, { toolCallId: "call-1", messages: [] });
    await tracing.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const spans = sink.spans();
    const executeTool = spans.find(
      (span) => span.name === "execute_tool book"
    )!;
    const lookups = spans.filter(
      (span) => span.name === "tools/call lookup_user"
    );
    const toolSpanContext = `00-${executeTool.traceId}-${executeTool.spanId}-01`;

    expect(executeTool.attributes["cloudflare.mcp.tool.name"]).toBe("book");
    expect(spans.filter((span) => span.name === "tools/call book")).toEqual([]);
    expect(lookups).toHaveLength(1);
    expect(lookups[0].parentSpanId).toBe(executeTool.spanId);
    expect(sent).toEqual([
      { tool: "book", traceparent: toolSpanContext },
      {
        tool: "lookup_user",
        traceparent: `00-${lookups[0].traceId}-${lookups[0].spanId}-01`
      },
      { tool: "book", traceparent: toolSpanContext }
    ]);
  }));
