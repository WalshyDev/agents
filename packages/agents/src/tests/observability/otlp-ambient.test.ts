import { describe, expect, it } from "vitest";
import { resolveMcpTracer } from "../../observability/mcp-tracing/recorder";
import { describeRequest } from "../../observability/mcp-tracing/semconv";
import {
  memoryExporter,
  type MemoryExporter
} from "../../observability/otlp/otlp";
import { otlpSpans, otlpTracing } from "../../observability/otlp/tracing";

/** A span of tracing `a` open, with tracing `b` opening spans inside it. */
async function nested(a: MemoryExporter, b: MemoryExporter) {
  const outer = otlpTracing({ exporter: a, runtime: null });
  const inner = otlpTracing({ exporter: b, runtime: null });
  const outerSpans = otlpSpans(outer);
  const innerSpans = otlpSpans(inner);

  const turn = outerSpans.start("invoke_agent support", {
    "gen_ai.operation.name": "invoke_agent"
  });
  await outerSpans.run(turn, async () => {
    await inner.tracer.withSpan("chat model", {}, async () => {});
    innerSpans.start("execute_tool search", {}).finish();
  });
  turn.finish();
  await Promise.all([outer.flush(), inner.flush()]);

  return {
    turn,
    innerSpans: b.spans().filter((span) => span.spanId !== turn.spanId)
  };
}

describe("ambient spans", () => {
  it.each([
    ["the same sink", true],
    ["another sink", false]
  ])(
    "leave another tracing's spans as roots on %s, as before MCP tracing",
    async (_label, shared) => {
      const a = memoryExporter();
      const b = shared ? a : memoryExporter();

      const { innerSpans } = await nested(a, b);

      expect(innerSpans.map((span) => span.name).sort()).toEqual([
        "chat model",
        "execute_tool search"
      ]);
      for (const span of innerSpans) {
        expect(span.parentSpanId).toBeUndefined();
        expect(span.links).toBeUndefined();
      }
    }
  );

  it("nest an agent span under an MCP span on the same sink, and link it otherwise", async () => {
    const shared = memoryExporter();
    const other = memoryExporter();
    const server = resolveMcpTracer({ tracing: { exporter: shared } }, {})!;
    const request = describeRequest(
      { id: 1, method: "tools/call", params: { name: "search" } },
      { kind: "server" }
    );

    const span = server.start(request);
    await span.run(async () => {
      for (const exporter of [shared, other]) {
        const tracing = otlpTracing({ exporter, runtime: null });
        await tracing.tracer.withSpan("chat model", {}, async () => {});
        await tracing.flush();
      }
    });

    const [same] = shared.spans().filter((each) => each.name === "chat model");
    const [elsewhere] = other.spans();
    expect(same.parentSpanId).toBe(span.spanId);
    expect(same.traceId).toBe(span.traceId);
    expect(elsewhere.parentSpanId).toBeUndefined();
    expect(elsewhere.links).toEqual([
      { traceId: span.traceId, spanId: span.spanId }
    ]);
  });
});
