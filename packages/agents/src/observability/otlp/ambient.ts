import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The OTLP span work runs under, whichever instrumentation opened it: an
 * agent's `execute_tool` span, or the server span of an MCP request. Each
 * tracing nests its own spans through its own storage; this one lets an MCP
 * client call made from an agent turn find the agent's span, and lets the
 * model call a tool handler makes find the MCP request's span.
 *
 * A span adopts an ambient span as its parent only when both export to the
 * same sink; otherwise the parent would be a span the sink never receives,
 * so it is linked instead.
 */
export type AmbientSpan = {
  readonly traceId: string;
  readonly spanId: string;
  /** Who opened the span: an OTLP tracing, or MCP instrumentation. */
  readonly source: "otlp" | "mcp";
  /** Where the span is exported, compared by identity. */
  readonly sink: object;
  /** False when the span is a remote context its caller didn't sample. */
  readonly sampled?: boolean;
};

const ambient = new AsyncLocalStorage<AmbientSpan>();

/** The OTLP span the current work runs under, if any. */
export function ambientSpan(): AmbientSpan | undefined {
  return ambient.getStore();
}

/** Runs `fn` with `span` as the ambient OTLP span. */
export function withAmbientSpan<R>(span: AmbientSpan, fn: () => R): R {
  return ambient.run(span, fn);
}

/**
 * How a span opened now relates to the ambient span: its parent when both
 * export to `sink` and the ambient span is sampled, a link when not, or
 * nothing. `accept` limits which instrumentations' spans count.
 */
export function relateToAmbient(
  sink: object,
  accept: (span: AmbientSpan) => boolean = () => true
): { parent?: AmbientSpan; link?: AmbientSpan } {
  const span = ambientSpan();
  if (span === undefined || !accept(span)) {
    return {};
  }

  if (span.sink === sink && span.sampled !== false) {
    return { parent: span };
  }

  return span.sampled === false ? {} : { link: span };
}
