/**
 * What a tool's `execute` and its `execute_tool` span tell each other while
 * the tool runs, so code the tool calls (the MCP client) can describe its
 * work on the span without knowing which tracer opened it.
 *
 * @internal
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { withAmbientSpan, type AmbientSpan } from "../otlp/ambient";
import type { AgentSpan } from "./tracer";

const toolSpan = new AsyncLocalStorage<AgentSpan>();
const claimed = new WeakSet<AgentSpan>();

/**
 * Runs `run`, a tool's work, with `span` as its `execute_tool` span. A tracer
 * whose spans go to OTLP without its own ambient span passes `ambient`, so an
 * MCP request the tool makes can send the span on and nest under it.
 */
export function runInToolSpan<T>(
  span: AgentSpan,
  run: () => T,
  ambient?: AmbientSpan
): T {
  if (ambient === undefined) {
    return toolSpan.run(span, run);
  }

  spanContexts.set(span, ambient);
  return toolSpan.run(span, () => withAmbientSpan(ambient, run));
}

/**
 * The `execute_tool` span of the tool that is running, to the first caller
 * only: a span describes one request, so a tool that makes several records
 * its first.
 */
export function claimToolSpan(): AgentSpan | undefined {
  const span = toolSpan.getStore();
  if (span === undefined || claimed.has(span)) return undefined;
  claimed.add(span);
  return span;
}

/** Where a span is exported, and its IDs: what a request it makes sends on. */
export type SpanContext = {
  readonly traceId: string;
  readonly spanId: string;
  /** The span's OTLP sink, compared by identity. */
  readonly sink: object;
};

/**
 * Each traced tool span's IDs and sink, set by a tracer whose spans go to
 * OTLP, so a request the tool makes can send the span on.
 */
export const spanContexts = new WeakMap<AgentSpan, SpanContext>();

const errorTypes = new WeakMap<object, string>();

/**
 * Gives `error` the `error.type` a span it fails records, for an error whose
 * class says little: an MCP tool's `isError` result, a JSON-RPC error.
 */
export function setErrorType(error: unknown, type: string): void {
  if (typeof error === "object" && error !== null) errorTypes.set(error, type);
}

/** The `error.type` {@link setErrorType} gave `error`, if any. */
export function errorTypeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null
    ? errorTypes.get(error)
    : undefined;
}
