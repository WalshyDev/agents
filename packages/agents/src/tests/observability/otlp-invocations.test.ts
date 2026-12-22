import { describe, expect, it } from "vitest";
import { runInInvocation } from "../../agent-invocation";
import type { AgentContextStore } from "../../internal_context";
import {
  type OTLPTraceRequest,
  type TracingWarning
} from "../../observability/otlp/otlp";
import { otlpTracing } from "../../observability/otlp/tracing";

/**
 * Agent tracing across Agent invocations: one tracing's spans, whatever
 * invocation ends them, are bounded together and flushed by `flush()`.
 */
const store = (): AgentContextStore => ({
  agent: { ctx: { waitUntil() {} } },
  connection: undefined,
  request: undefined,
  email: undefined
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A sink that takes 30 ms to accept a batch: `flush()` must wait for it. */
function slowSink() {
  const delivered: string[] = [];
  return {
    delivered,
    async ingest(payload: OTLPTraceRequest) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (const resource of payload.resourceSpans) {
        for (const scope of resource.scopeSpans) {
          delivered.push(...scope.spans.map((span) => span.name));
        }
      }
      return new Response(null);
    }
  };
}

describe("agent tracing across invocations", () => {
  it("bounds what spans of many invocations hold while the sink doesn't answer", async () => {
    const warnings: TracingWarning[] = [];
    const tracing = otlpTracing({
      exporter: {
        ingest: (_payload: OTLPTraceRequest) => new Promise<Response>(() => {})
      },
      runtime: null,
      onError: (warning) => warnings.push(warning)
    });
    const big = "x".repeat(2 * 1024 * 1024);

    for (let index = 0; index < 40; index++) {
      await runInInvocation(store(), async () => {
        await tracing.tracer.withSpan(
          "execute_tool big",
          { "gen_ai.operation.name": "execute_tool", payload: big },
          async () => {}
        );
      });
    }
    await settle();

    const dropped = warnings
      .filter((warning) => warning.name === "spans_dropped")
      .reduce((sum, warning) => sum + Number(warning.fields.dropped), 0);
    // 40 spans of 2 MB cannot all be held: the shared cap is 12 MiB.
    expect(dropped).toBeGreaterThanOrEqual(30);
  });

  it("flush() outside an invocation sends every span ended so far", async () => {
    const sink = slowSink();
    const tracing = otlpTracing({ exporter: sink, runtime: null });

    await runInInvocation(store(), async () => {
      await tracing.tracer.withSpan("first", {}, async () => {});
      await tracing.flush();
      await tracing.tracer.withSpan("second", {}, async () => {});
    });
    await tracing.flush();

    expect([...sink.delivered].sort()).toEqual(["first", "second"]);
  });

  it("a span that ends after its invocation is sent by the next flush()", async () => {
    const sink = slowSink();
    const tracing = otlpTracing({ exporter: sink, runtime: null });
    let finish: (() => void) | undefined;

    await runInInvocation(store(), async () => {
      void tracing.tracer.withSpan(
        "late",
        {},
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
    });
    finish?.();
    await settle();

    await runInInvocation(store(), async () => {
      await tracing.flush();
    });

    expect(sink.delivered).toEqual(["late"]);
  });
});
