/**
 * Server spans for an MCP server: one SERVER span per JSON-RPC request,
 * recorded where every Agents SDK server stack meets the MCP SDK, the
 * transport a server is connected to. After `server.connect(transport)`,
 * the transport's `onmessage` (set by the SDK) and `send` are wrapped: a
 * request starts a span and its handler runs under it; the response to that
 * request ends it, as does `notifications/cancelled` for it or the
 * transport closing first. The same wrapping serves SDK v1 and v2
 * transports.
 *
 * Not covered: a task-augmented request (its result goes through the task
 * queue, so its span ends when the task's first response is sent, or with
 * the transport), and `subscriptions/listen`, which the SDK serves before
 * any server instance exists.
 */
import type { McpSpan, McpTracer } from "./recorder";
import {
  describeRequest,
  McpAttributes,
  OTHER_METHOD,
  parseTraceparent,
  peerOf,
  type McpNetwork,
  type McpPeer,
  type McpRequestSpan,
  type McpResponse,
  type McpSpanAttributes,
  type McpTraceContext
} from "./semconv";

/** What an HTTP transport states as `network.*`. */
export const HTTP_NETWORK: McpNetwork = {
  transport: "tcp",
  protocolName: "http"
};

export type ServerTransportTracing = {
  /**
   * The tracer of the invocation the current message arrived in, or
   * `undefined` to record nothing for it.
   */
  readonly tracer: () => McpTracer | undefined;
  /** The `McpServer` or `Server` (SDK v1 or v2) connected to the transport. */
  readonly server: unknown;
  readonly network?: McpNetwork;
  /** The session the transport serves, for sessionful transports. */
  readonly sessionId?: () => string | undefined;
  /** A message the host replays (a restored initialize) is observed, not recorded. */
  readonly replayed?: (message: unknown) => boolean;
  /** An initialize request from earlier in the session, for the client's identity. */
  readonly initialize?: unknown;
  /** Keeps the current invocation alive until a span is exported. */
  readonly waitUntil?: () => ((promise: Promise<unknown>) => void) | undefined;
  /** Called when a request starts a span. */
  readonly onSpan?: () => void;
};

type TransportLike = {
  onmessage?: (message: unknown, extra?: unknown) => void;
  onclose?: () => void;
  send(message: unknown, options?: unknown): Promise<void>;
  sessionId?: string;
};

type Pending = { readonly span: McpSpan; readonly initialize: boolean };

/**
 * Requests a transport may have in flight before the oldest is given up on.
 * A response that never comes (a task-augmented request, a lost stream)
 * would otherwise hold its span until the transport closes.
 */
const MAX_PENDING = 1000;

const instrumented = new WeakSet<object>();

/**
 * Wraps a connected server transport so each request it receives records a
 * SERVER span. Call after `server.connect(transport)`; a transport is
 * wrapped once. Tracing never throws into the server.
 */
export function instrumentServerTransport(
  transport: object,
  options: ServerTransportTracing
): void {
  const target = transport as TransportLike;
  const onmessage = target.onmessage;
  if (instrumented.has(transport) || typeof onmessage !== "function") return;

  instrumented.add(transport);
  warnIfUpstreamTraces(options.server);

  const session: { client?: McpPeer; protocolVersion?: string } = {};
  observeInitialize(session, options.initialize);

  const pending = new Map<string | number, Pending>();
  const server = serverInfoOf(options.server);
  const isRegistered = registryOf(options.server);

  const start = (message: unknown, extra: unknown): McpSpan | undefined => {
    if (!isRequest(message)) {
      return undefined;
    }

    const initialize = message.method === "initialize";
    if (initialize) {
      observeInitialize(session, message);
    }

    if (options.replayed?.(message) === true || pending.has(message.id)) {
      return undefined;
    }

    const request = describeRequest(message, {
      kind: "server",
      sessionId: options.sessionId?.() ?? target.sessionId,
      protocolVersion:
        headerOf(extra, "mcp-protocol-version") ?? session.protocolVersion,
      client: session.client,
      server,
      network: options.network,
      userAgent: headerOf(extra, "user-agent"),
      isRegistered
    });

    const httpContext = parseTraceparent(
      headerOf(extra, "traceparent"),
      headerOf(extra, "tracestate")
    );
    const tracer = options.tracer();
    if (tracer === undefined) {
      return undefined;
    }

    const span = tracer.start(request, {
      links: httpContext === undefined ? [] : [httpContext],
      waitUntil: options.waitUntil?.()
    });

    options.onSpan?.();
    if (!span.recording) {
      return span;
    }

    pending.set(message.id, { span, initialize });
    if (pending.size > MAX_PENDING) {
      const [oldestId, oldest] = pending.entries().next().value!;
      pending.delete(oldestId);
      oldest.span.end({ type: "cancelled", reason: "abandoned" });
    }

    return span;
  };

  // The SDK sends no response to a request its client cancelled.
  const cancel = (message: unknown) => {
    if (!isRecord(message) || message.method !== "notifications/cancelled") {
      return;
    }

    const params = isRecord(message.params) ? message.params : undefined;
    const requestId = params?.requestId;
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      return;
    }

    const entry = pending.get(requestId);
    if (entry === undefined) return;

    pending.delete(requestId);
    entry.span.end({ type: "cancelled" });
  };

  target.onmessage = function (this: unknown, message, extra) {
    let span: McpSpan | undefined;
    try {
      cancel(message);
      span = start(message, extra);
    } catch (error) {
      options.tracer()?.report("start", error);
    }

    if (span === undefined) {
      return onmessage.call(this, message, extra);
    }

    return span.run(() => onmessage.call(this, message, extra));
  };

  const send = target.send;
  target.send = async function (this: unknown, message, sendOptions) {
    let ending: { span: McpSpan; response: McpResponse } | undefined;
    try {
      ending = takeResponse(pending, session, message);
    } catch (error) {
      options.tracer()?.report("finish", error);
    }

    try {
      return await send.call(this, message, sendOptions);
    } finally {
      ending?.span.end(ending.response);
    }
  };

  const onclose = target.onclose;
  target.onclose = function (this: unknown) {
    // The caller went away before a response: a cancellation, not a fault.
    for (const { span } of pending.values()) {
      span.end({ type: "cancelled" });
    }
    pending.clear();
    return onclose?.call(this);
  };
}

/** The span a response ends, with the response, if it answers a pending request. */
function takeResponse(
  pending: Map<string | number, Pending>,
  session: { protocolVersion?: string },
  message: unknown
): { span: McpSpan; response: McpResponse } | undefined {
  if (!isRecord(message) || "method" in message) {
    return undefined;
  }

  const id = message.id;
  if (typeof id !== "string" && typeof id !== "number") {
    return undefined;
  }

  const entry = pending.get(id);
  if (entry === undefined) {
    return undefined;
  }

  pending.delete(id);

  if (isRecord(message.error)) {
    const code = message.error.code;
    return {
      span: entry.span,
      response: {
        type: "error",
        code: typeof code === "number" ? code : -32_603,
        message:
          typeof message.error.message === "string"
            ? message.error.message
            : undefined
      }
    };
  }

  if (
    entry.initialize &&
    isRecord(message.result) &&
    typeof message.result.protocolVersion === "string"
  ) {
    session.protocolVersion = message.result.protocolVersion;
  }

  return {
    span: entry.span,
    response: { type: "result", result: message.result }
  };
}

function observeInitialize(
  session: { client?: McpPeer; protocolVersion?: string },
  message: unknown
): void {
  if (!isRecord(message) || message.method !== "initialize") return;

  const params = isRecord(message.params) ? message.params : undefined;
  session.client = peerOf(params?.clientInfo) ?? session.client;

  if (typeof params?.protocolVersion === "string") {
    session.protocolVersion ??= params.protocolVersion;
  }
}

function isRequest(
  message: unknown
): message is { id: string | number; method: string; params?: unknown } {
  return (
    isRecord(message) &&
    typeof message.method === "string" &&
    (typeof message.id === "string" || typeof message.id === "number")
  );
}

/** The low-level `Server` behind an `McpServer`, or the server itself. */
function protocolOf(server: unknown): Record<string, unknown> | undefined {
  if (!isRecord(server)) {
    return undefined;
  }

  return isRecord(server.server) ? server.server : server;
}

function serverInfoOf(server: unknown): McpPeer | undefined {
  return peerOf(protocolOf(server)?._serverInfo);
}

/**
 * Whether a tool or prompt is registered, for an `McpServer` (SDK v1 or
 * v2). A low-level `Server` has no registry: the outcome decides.
 */
function registryOf(
  server: unknown
):
  | ((kind: "tool" | "prompt", name: string) => boolean | undefined)
  | undefined {
  if (!isRecord(server)) {
    return undefined;
  }

  const tools = server._registeredTools;
  const prompts = server._registeredPrompts;
  if (!isRecord(tools) || !isRecord(prompts)) {
    return undefined;
  }

  return (kind, name) =>
    Object.prototype.hasOwnProperty.call(
      kind === "tool" ? tools : prompts,
      name
    );
}

/** Reads a request header from SDK v2 (`request`) or v1 (`requestInfo`) extra info. */
function headerOf(extra: unknown, name: string): string | undefined {
  if (!isRecord(extra)) {
    return undefined;
  }

  const request = extra.request;
  if (request instanceof Request) {
    return request.headers.get(name) ?? undefined;
  }

  const requestInfo = isRecord(extra.requestInfo)
    ? extra.requestInfo
    : undefined;
  const headers = requestInfo?.headers;
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }

  if (!isRecord(headers)) {
    return undefined;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;

    if (typeof value === "string") {
      return value;
    }

    return Array.isArray(value) && typeof value[0] === "string"
      ? value[0]
      : undefined;
  }

  return undefined;
}

/** Where `@opentelemetry/api` 1.x keeps its global registrations. */
const OTEL_GLOBAL = Symbol.for("opentelemetry.js.api.1");
let warnedUpstream = false;

/**
 * The MCP TypeScript SDK can trace a server through the global
 * OpenTelemetry API when the server is created with `openTelemetry: true`.
 * With an OpenTelemetry setup registered too, each request would be
 * recorded twice.
 */
export function upstreamTraces(server: unknown): boolean {
  const protocol = protocolOf(server);
  if (protocol?._instrumentation === undefined) {
    return false;
  }

  const registry = (globalThis as Record<symbol, unknown>)[OTEL_GLOBAL];
  return isRecord(registry) && registry.trace !== undefined;
}

function warnIfUpstreamTraces(server: unknown): void {
  if (warnedUpstream || !upstreamTraces(server)) return;

  warnedUpstream = true;
  console.warn(
    "agents: this MCP server is also traced by the MCP SDK's OpenTelemetry instrumentation, so each request is recorded twice. Create the server without `openTelemetry: true`, or turn off Agents SDK MCP tracing with `mcpTracing: false`."
  );
}

/** A server span for a request refused with HTTP 401 or 403 before it reached the server. */
export function recordAuthFailure(
  tracer: McpTracer,
  request: Request,
  status: number,
  options: {
    readonly network?: McpNetwork;
    readonly waitUntil?: (promise: Promise<unknown>) => void;
    /** The JSON-RPC message, when the body was read; else the method comes from `Mcp-Method`. */
    readonly message?: unknown;
  }
): void {
  try {
    const message = isRequest(options.message)
      ? options.message
      : {
          method: request.headers.get("mcp-method") ?? OTHER_METHOD,
          params: {}
        };
    const described = describeRequest(message, {
      kind: "server",
      protocolVersion: request.headers.get("mcp-protocol-version") ?? undefined,
      network: options.network,
      userAgent: request.headers.get("user-agent") ?? undefined,
      // A refused request's tool or prompt name is unverified.
      isRegistered: () => false
    });
    const httpContext = parseTraceparent(
      request.headers.get("traceparent"),
      request.headers.get("tracestate")
    );
    const links: McpTraceContext[] =
      httpContext === undefined ? [] : [httpContext];

    tracer
      .start(refused(described), { links, waitUntil: options.waitUntil })
      .end({ type: "auth_failed", status });
  } catch (error) {
    tracer.report("auth_failure", error);
  }
}

/** What a caller without a valid token chose and a refused span leaves out. */
const UNVERIFIED_ATTRIBUTES: ReadonlySet<string> = new Set([
  McpAttributes.ResourceUri,
  McpAttributes.JsonRpcRequestId
]);

/**
 * A refused request's span, without the resource URI or request ID a caller
 * without a valid token chose. Its trace context is kept, so an agent's
 * refused call still joins the agent's trace.
 */
function refused(described: McpRequestSpan): McpRequestSpan {
  const attributes: McpSpanAttributes = {};
  for (const [key, value] of Object.entries(described.attributes)) {
    if (!UNVERIFIED_ATTRIBUTES.has(key)) {
      attributes[key] = value;
    }
  }

  return { ...described, attributes };
}

/**
 * Instruments the transport `product` connects to next: the hook the
 * per-request handlers use, whose transports the SDK creates.
 */
export function instrumentNextConnect(
  product: unknown,
  options: Omit<ServerTransportTracing, "server">
): void {
  const protocol = protocolOf(product);
  const connect = protocol?.connect;
  if (protocol === undefined || typeof connect !== "function") return;

  const own = Object.prototype.hasOwnProperty.call(protocol, "connect");
  const restore = () => {
    if (own) {
      protocol.connect = connect;
    } else {
      delete protocol.connect;
    }
  };

  protocol.connect = async function (
    this: unknown,
    transport: unknown,
    ...rest: unknown[]
  ) {
    restore();
    const result: unknown = await connect.call(this, transport, ...rest);

    try {
      if (isRecord(transport)) {
        instrumentServerTransport(transport, { ...options, server: product });
      }
    } catch (error) {
      options.tracer()?.report("instrument", error);
    }

    return result;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Execution contexts of requests that reached an MCP server handler. */
const handledContexts = new WeakSet<object>();

/** Notes that the request with `ctx` reached an MCP server handler. */
export function markMcpHandled(ctx: object | undefined): void {
  if (ctx !== undefined) {
    handledContexts.add(ctx);
  }
}

/** Whether the request with `ctx` reached an MCP server handler. */
export function mcpHandled(ctx: object): boolean {
  return handledContexts.has(ctx);
}
