/**
 * Client spans for an MCP client: one CLIENT span per request the client
 * sends, recorded where every request leaves an MCP SDK v2 `Client`, its
 * `request()`. The span's context goes into the request's `_meta` as
 * `traceparent`, so the server's span joins the client's trace.
 *
 * `MCPClientManager.callTool` describes a tool's first `tools/call` on the
 * agent's `execute_tool` span (`describeMcpToolCall`), as the conventions
 * ask. When that span is exported to the same sink, the call records no span
 * of its own and sends that span's context instead, or the caller's own
 * `traceparent` unchanged. Later calls under the same tool record CLIENT
 * spans as its children.
 */
import { ProtocolError } from "@modelcontextprotocol/client";
import { describedToolCall, outsideDescribedToolCall } from "../mcp-tool-call";
import { spanContexts, type SpanContext } from "../tracing/tool-span";
import type { McpTracer } from "./recorder";
import {
  describeRequest,
  peerOf,
  withTraceContext,
  type McpNetwork,
  type McpPeer,
  type McpResponse
} from "./semconv";

export type ClientTracing = {
  readonly tracer: McpTracer;
  /** This client's name and version, as sent in `clientInfo`. */
  readonly client?: McpPeer;
  readonly network?: McpNetwork;
  /** The server's host name and port, from its URL. */
  readonly serverAddress?: string;
  readonly serverPort?: number;
};

type ClientLike = {
  request: (...args: unknown[]) => unknown;
  transport?: { sessionId?: unknown };
  getServerVersion?: () => unknown;
  getNegotiatedProtocolVersion?: () => unknown;
};

const instrumented = new WeakSet<object>();

/** Wraps `client.request` so each request records a CLIENT span. */
export function instrumentClient(client: object, options: ClientTracing): void {
  if (instrumented.has(client)) return;

  const target = client as ClientLike;
  const request = target.request;
  if (typeof request !== "function") return;

  instrumented.add(client);

  target.request = function (this: unknown, ...args: unknown[]) {
    let traced: Traced | undefined;
    try {
      traced = trace(target, options, args[0]);
    } catch (error) {
      options.tracer.report("start", error);
    }

    // What the request starts, such as an elicitation handler, is not the
    // described call it may be part of.
    if (traced === undefined) {
      return outsideDescribedToolCall(() => request.apply(this, args));
    }

    const { sent, finish, run } = traced;
    const signal = signalOf(args);
    const call = () =>
      outsideDescribedToolCall(() =>
        request.apply(this, [sent, ...args.slice(1)])
      );

    let pending: unknown;
    try {
      pending = run(call);
    } catch (error) {
      finish(responseOfError(error, signal));
      throw error;
    }

    return Promise.resolve(pending).then(
      (result: unknown) => {
        finish({ type: "result", result });
        return result;
      },
      (error: unknown) => {
        finish(responseOfError(error, signal));
        throw error;
      }
    );
  };
}

type Traced = {
  /** The request to send, with the trace context in its `_meta`. */
  readonly sent: unknown;
  readonly run: <T>(fn: () => T) => T;
  readonly finish: (response: McpResponse) => void;
};

function trace(
  client: ClientLike,
  options: ClientTracing,
  message: unknown
): Traced | undefined {
  if (!isRecord(message) || typeof message.method !== "string") {
    return undefined;
  }

  const request = describeRequest(
    { method: message.method, params: message.params },
    {
      kind: "client",
      sessionId: stringOf(client.transport?.sessionId),
      protocolVersion: stringOf(
        safeCall(client.getNegotiatedProtocolVersion, client)
      ),
      client: options.client,
      server: peerOf(safeCall(client.getServerVersion, client)),
      network: options.network,
      serverAddress: options.serverAddress,
      serverPort: options.serverPort
    }
  );

  const toolSpan = describingSpan(message, options.tracer.sink);
  if (toolSpan !== undefined) {
    return underToolSpan(toolSpan, message, request.parent !== undefined);
  }

  const span = options.tracer.start(request);
  return {
    sent: {
      ...message,
      params: withTraceContext(message.params, span.traceContext)
    },
    run: (fn) => span.run(fn),
    finish: (response) => span.end(response)
  };
}

/**
 * The `execute_tool` span that already describes `message`, when it goes to
 * `sink`: the span of the described call it belongs to, for the same tool.
 */
function describingSpan(
  message: Record<string, unknown>,
  sink: object
): SpanContext | undefined {
  const described = describedToolCall();
  if (described === undefined || message.method !== "tools/call") {
    return undefined;
  }

  const params = message.params;
  if (!isRecord(params) || params.name !== described.toolName) {
    return undefined;
  }

  const context = spanContexts.get(described.span);
  return context?.sink === sink ? context : undefined;
}

/**
 * Sends a `tools/call` that the agent's `execute_tool` span already
 * describes, with no span of its own: with that span's context, or the
 * caller's own `traceparent` unchanged.
 */
function underToolSpan(
  toolSpan: SpanContext,
  message: Record<string, unknown>,
  keepCallerContext: boolean
): Traced {
  const sent = keepCallerContext
    ? message
    : {
        ...message,
        params: withTraceContext(message.params, {
          traceId: toolSpan.traceId,
          spanId: toolSpan.spanId,
          sampled: true
        })
      };

  return {
    sent,
    run: (fn) => fn(),
    finish: () => {}
  };
}

/** The caller's `AbortSignal`, from `request(request, options)` or `request(request, schema, options)`. */
function signalOf(args: readonly unknown[]): AbortSignal | undefined {
  for (const candidate of args.slice(1, 3)) {
    const signal = isRecord(candidate) ? candidate.signal : undefined;
    if (signal instanceof AbortSignal) {
      return signal;
    }
  }

  return undefined;
}

function responseOfError(
  error: unknown,
  signal: AbortSignal | undefined
): McpResponse {
  // The SDK reports an abort like a timeout; the caller's signal tells them apart.
  if (signal?.aborted === true) {
    return { type: "cancelled" };
  }

  // An abort the caller's signal doesn't show, such as a DOMException.
  if (isRecord(error) && error.name === "AbortError") {
    return { type: "cancelled" };
  }

  // Only the SDK's own class carries a JSON-RPC code: a DOMException's
  // numeric code is not one.
  if (ProtocolError.isInstance(error)) {
    return { type: "error", code: error.code, message: error.message };
  }

  const code = isRecord(error) ? error.code : undefined;

  if (code === "REQUEST_TIMEOUT") {
    return { type: "timeout" };
  }

  // The server refused the credentials (`SdkHttpError` carries the status;
  // a 401 the client couldn't recover from is an `UnauthorizedError`).
  const status = isRecord(error) ? error.status : undefined;
  if (status === 401 || status === 403) {
    return { type: "auth_failed", status };
  }

  if (isRecord(error) && error.name === "UnauthorizedError") {
    return { type: "auth_failed", status: 401 };
  }

  return { type: "failed", error };
}

function safeCall(fn: (() => unknown) | undefined, self: unknown): unknown {
  if (typeof fn !== "function") {
    return undefined;
  }

  try {
    return fn.call(self);
  } catch {
    return undefined;
  }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
