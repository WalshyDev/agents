import { describe, expect, it } from "vitest";
import { resolveMcpTracer } from "../../observability/mcp-tracing/recorder";
import { instrumentServerTransport } from "../../observability/mcp-tracing/server";
import { memoryExporter } from "../../observability/otlp/otlp";

/** A transport the way a connected server leaves it: `onmessage` set, `send` live. */
function fakeTransport() {
  const sent: unknown[] = [];
  return {
    sent,
    onmessage: (_message: unknown) => {},
    onclose: () => {},
    async send(message: unknown) {
      sent.push(message);
    }
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("server transport tracing", () => {
  it("gives up on the oldest request once 1,000 are in flight", async () => {
    const spans = memoryExporter();
    const transport = fakeTransport();
    instrumentServerTransport(transport, {
      tracer: () => resolveMcpTracer({ tracing: { exporter: spans } }, {})!,
      server: {}
    });

    for (let id = 0; id <= 1000; id++) {
      transport.onmessage({ jsonrpc: "2.0", id, method: "ping" });
    }
    await settle();

    const ended = spans.spans();
    expect(ended).toHaveLength(1);
    expect(ended[0].attributes).toMatchObject({
      "jsonrpc.request.id": "0",
      "cloudflare.mcp.outcome": "cancelled",
      "error.type": "abandoned"
    });

    transport.onclose();
    await settle();
    expect(spans.spans()).toHaveLength(1001);
  });

  it("ignores a cancellation for a request it doesn't know", async () => {
    const spans = memoryExporter();
    const transport = fakeTransport();
    instrumentServerTransport(transport, {
      tracer: () => resolveMcpTracer({ tracing: { exporter: spans } }, {})!,
      server: {}
    });

    transport.onmessage({ jsonrpc: "2.0", id: 1, method: "ping" });
    transport.onmessage({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 99 }
    });
    await transport.send({ jsonrpc: "2.0", id: 1, result: {} });
    await settle();

    expect(
      spans.spans().map((span) => span.attributes["cloudflare.mcp.outcome"])
    ).toEqual(["success"]);
  });
});
