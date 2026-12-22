import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall
} from "@earendil-works/pi-ai";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, expect, it } from "vitest";
import { describeMcpToolCall } from "../../mcp-tool-call";
import { instrumentClient } from "../../mcp-tracing/client";
import { resolveMcpTracer } from "../../mcp-tracing/recorder";
import { memoryExporter } from "../index";
import { openTestAgent } from "./harness";

const agents: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
});

it("sends a Pi tool's execute_tool span to the MCP server, and nests a second call under it", async () => {
  const sink = memoryExporter();
  const sent: { params: { _meta?: { traceparent?: string } } }[] = [];
  const client = {
    async request(message: { params: { _meta?: { traceparent?: string } } }) {
      sent.push(message);
      return { content: [] };
    }
  };
  instrumentClient(client, {
    tracer: resolveMcpTracer({ tracing: { exporter: sink } }, {})!
  });
  const call = () =>
    describeMcpToolCall(
      "get_forecast",
      () => undefined,
      undefined,
      () =>
        client.request({
          method: "tools/call",
          params: { name: "get_forecast" }
        } as never)
    );

  const tool: ToolRegistration = {
    name: "forecast",
    description: "Get a forecast.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      await call();
      await call();
      return { output: [{ type: "text", text: "sunny" }] };
    }
  };
  const extension: Extension = { name: "forecasts", tools: [tool] };
  const agent = await openTestAgent({
    responses: [
      fauxAssistantMessage(fauxToolCall("forecast", {}), {
        stopReason: "toolUse"
      }),
      fauxAssistantMessage(fauxText("Sunny."))
    ],
    extensions: [extension],
    exporter: sink
  });
  agents.push(agent);

  expect((await agent.ask("Forecast?")).status).toBe("done");
  await agent.tracing.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));

  const spans = sink.spans();
  const executeTool = spans.find(
    (span) => span.name === "execute_tool forecast"
  )!;
  const calls = spans.filter((span) => span.name === "tools/call get_forecast");

  expect(executeTool.attributes["cloudflare.mcp.tool.name"]).toBe(
    "get_forecast"
  );
  expect(sent[0].params._meta?.traceparent).toBe(
    `00-${executeTool.traceId}-${executeTool.spanId}-01`
  );
  expect(calls).toHaveLength(1);
  expect(calls[0].traceId).toBe(executeTool.traceId);
  expect(calls[0].parentSpanId).toBe(executeTool.spanId);
});
