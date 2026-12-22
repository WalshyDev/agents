import { AGENT_RECORDING, agentMcpTracing } from "agents/internal";
import { memoryExporter } from "agents/observability";
import { describe, expect, it } from "vitest";
import { AIChatAgent } from "../";

/** An AIChatAgent's fields, on the real class, without starting one. */
function chat(fields: Record<string, unknown>) {
  return Object.assign(Object.create(AIChatAgent.prototype) as object, fields);
}

describe("AIChatAgent's MCP client tracing", () => {
  it("records nothing while AIChatAgent traces natively", () => {
    expect(agentMcpTracing(chat({}))).toBe(false);
  });

  it("follows AIChatAgent's tracing, content settings included", () => {
    const tracing = { exporter: memoryExporter(), content: false };

    const setting = agentMcpTracing(chat({ tracing }));
    expect(setting).toMatchObject({ tracing });
    expect((setting as Record<symbol, unknown>)[AGENT_RECORDING]).toEqual({
      recording: tracing,
      storeTools: undefined
    });
  });

  it("records tool payloads as storeTools says", () => {
    const tracing = { exporter: memoryExporter() };

    const setting = agentMcpTracing(chat({ tracing, storeTools: false }));
    expect(setting).toMatchObject({ tracing });
    expect((setting as Record<symbol, unknown>)[AGENT_RECORDING]).toEqual({
      recording: tracing,
      storeTools: false
    });
  });

  it("lets an explicit mcpTracing win, keeping AIChatAgent's tracing as its destination", () => {
    const tracing = { exporter: memoryExporter(), content: false };

    expect(
      agentMcpTracing(chat({ tracing, mcpTracing: { storeArguments: true } }))
    ).toMatchObject({ storeArguments: true, tracing });
    expect(agentMcpTracing(chat({ tracing, mcpTracing: false }))).toBe(false);
  });
});
