import { AGENT_RECORDING, agentMcpTracing } from "agents/internal";
import { memoryExporter } from "agents/observability";
import { describe, expect, it } from "vitest";
import { Think } from "../think";

/** A Think agent's fields, on the real class, without starting one. */
function think(fields: Record<string, unknown>) {
  return Object.assign(Object.create(Think.prototype) as object, fields);
}

describe("Think's MCP client tracing", () => {
  it("records nothing while Think traces natively", () => {
    expect(agentMcpTracing(think({}))).toBe(false);
  });

  it("follows Think's tracing, content settings included", () => {
    const tracing = { exporter: memoryExporter(), content: false };

    const setting = agentMcpTracing(think({ tracing }));
    expect(setting).toMatchObject({ tracing });
    expect((setting as Record<symbol, unknown>)[AGENT_RECORDING]).toEqual({
      recording: tracing,
      storeTools: undefined
    });
  });

  it("records tool payloads as storeTools says", () => {
    const tracing = { exporter: memoryExporter() };

    const setting = agentMcpTracing(think({ tracing, storeTools: false }));
    expect(setting).toMatchObject({ tracing });
    expect((setting as Record<symbol, unknown>)[AGENT_RECORDING]).toEqual({
      recording: tracing,
      storeTools: false
    });
  });

  it("lets an explicit mcpTracing win, keeping Think's tracing as its destination", () => {
    const tracing = { exporter: memoryExporter(), content: false };

    expect(
      agentMcpTracing(think({ tracing, mcpTracing: { storeArguments: true } }))
    ).toMatchObject({ storeArguments: true, tracing });
    expect(agentMcpTracing(think({ tracing, mcpTracing: false }))).toBe(false);
  });
});
