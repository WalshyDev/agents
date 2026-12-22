/**
 * MCP spans as the OpenTelemetry MCP semantic conventions describe them
 * (https://github.com/open-telemetry/semantic-conventions-genai,
 * `docs/mcp/README.md`): JSON-RPC messages and what is known about the
 * peers in, span names, kinds and attributes out.
 *
 * Pure: this module imports nothing, knows no transport, exporter or
 * runtime, and builds plain values. The `cloudflare.mcp.*` attributes cover what
 * the conventions have no attribute for yet: the peers' names and versions,
 * the outcome of a request, and the size of its response.
 */

// ------------------------------------------------------------- attributes

export const McpAttributes = {
  MethodName: "mcp.method.name",
  SessionId: "mcp.session.id",
  ProtocolVersion: "mcp.protocol.version",
  ResourceUri: "mcp.resource.uri",
  JsonRpcRequestId: "jsonrpc.request.id",
  RpcStatusCode: "rpc.status_code",
  ErrorType: "error.type",
  NetworkTransport: "network.transport",
  NetworkProtocolName: "network.protocol.name",
  NetworkProtocolVersion: "network.protocol.version",
  HttpResponseStatusCode: "http.response.status_code",
  ServerAddress: "server.address",
  UserAgentOriginal: "user_agent.original",
  ServerPort: "server.port",
  GenAIOperationName: "gen_ai.operation.name",
  GenAIToolName: "gen_ai.tool.name",
  GenAIPromptName: "gen_ai.prompt.name",
  GenAIToolCallArguments: "gen_ai.tool.call.arguments",
  GenAIToolCallResult: "gen_ai.tool.call.result",
  ClientName: "cloudflare.mcp.client.name",
  ClientVersion: "cloudflare.mcp.client.version",
  ServerName: "cloudflare.mcp.server.name",
  ServerVersion: "cloudflare.mcp.server.version",
  Outcome: "cloudflare.mcp.outcome",
  ResponseSize: "cloudflare.mcp.response.size"
} as const;

/** `_meta` keys the MCP specification reserves for trace context and peer identity. */
export const McpMetaKeys = {
  Traceparent: "traceparent",
  Tracestate: "tracestate",
  ClientInfo: "io.modelcontextprotocol/clientInfo",
  ServerInfo: "io.modelcontextprotocol/serverInfo",
  ProtocolVersion: "io.modelcontextprotocol/protocolVersion"
} as const;

/**
 * How a request ended, for dashboards that count only server-caused
 * failures as errors:
 *
 * - `success`: a result.
 * - `tool_error`: a `tools/call` result with `isError: true`.
 * - `invalid_request`: the caller's fault (parse error, invalid request,
 *   unknown method, invalid params, resource not found).
 * - `auth_failed`: the request was refused with HTTP 401 or 403.
 * - `cancelled`: the caller cancelled the request or went away before a
 *   response was sent.
 * - `server_error`: any other JSON-RPC error, an exception, or a timeout.
 */
export type McpOutcome =
  | "success"
  | "tool_error"
  | "server_error"
  | "invalid_request"
  | "auth_failed"
  | "cancelled";

/** Which side of the exchange a span records. */
export type McpSpanKind = "server" | "client";

/** A span attribute value. */
export type McpAttributeValue = string | number | boolean;

/** Span attributes, as this module builds them. */
export type McpSpanAttributes = Record<string, McpAttributeValue>;

/** The method name a server records for a method the specification doesn't define. */
export const OTHER_METHOD = "_OTHER";

/** The `error.type` for an error with no better name. */
const OTHER_ERROR = "_OTHER";

/** JSON-RPC codes that are the caller's fault, not the receiver's. */
const INVALID_REQUEST_CODES = new Set([
  -32_700, // parse error
  -32_600, // invalid request
  -32_601, // method not found
  -32_602, // invalid params
  -32_002 // resource not found
]);
const INVALID_PARAMS = -32_602;
const METHOD_NOT_FOUND = -32_601;

/** Every request and notification the specification defines, 2024-11-05 to 2026-07-28. */
const KNOWN_METHODS = new Set([
  "initialize",
  "ping",
  "server/discover",
  "subscriptions/listen",
  "tools/list",
  "tools/call",
  "prompts/list",
  "prompts/get",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe",
  "completion/complete",
  "logging/setLevel",
  "sampling/createMessage",
  "elicitation/create",
  "roots/list",
  "tasks/get",
  "tasks/result",
  "tasks/list",
  "tasks/cancel",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/message",
  "notifications/resources/updated",
  "notifications/resources/list_changed",
  "notifications/tools/list_changed",
  "notifications/prompts/list_changed",
  "notifications/roots/list_changed",
  "notifications/elicitation/complete",
  "notifications/tasks/status"
]);

/**
 * Protocol versions a server records as a client states them. A version
 * the client sends but nobody negotiated is client-chosen text, so anything
 * else is left out.
 */
const KNOWN_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
  "2026-07-28"
]);

const RESOURCE_URI_METHODS = new Set([
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe"
]);

/** Peer names and versions are client-chosen text: kept short. */
const MAX_PEER_FIELD = 256;
/** Resource URIs are cut to this many characters. */
const MAX_URI_LENGTH = 1024;
/** User agents are cut to this many characters. */
const MAX_USER_AGENT_LENGTH = 256;
/** JSON-RPC request IDs are cut to this many characters. */
const MAX_REQUEST_ID_LENGTH = 128;
/** A W3C `tracestate` is at most 512 characters. */
const MAX_TRACESTATE = 512;

// ---------------------------------------------------------- trace context

/** A W3C trace context, as `traceparent` carries it. */
export type McpTraceContext = {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
  readonly tracestate?: string;
};

const TRACEPARENT =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})/;

/** Parses a W3C `traceparent`. Invalid or all-zero IDs give `undefined`. */
export function parseTraceparent(
  traceparent: unknown,
  tracestate?: unknown
): McpTraceContext | undefined {
  if (typeof traceparent !== "string") {
    return undefined;
  }

  const match = TRACEPARENT.exec(traceparent.trim().toLowerCase());
  if (match === null) {
    return undefined;
  }

  const [, version, traceId, spanId, flags] = match;
  if (version === "ff" || /^0+$/.test(traceId) || /^0+$/.test(spanId)) {
    return undefined;
  }

  const state =
    typeof tracestate === "string" && tracestate.length <= MAX_TRACESTATE
      ? tracestate
      : undefined;

  return {
    traceId,
    spanId,
    sampled: (Number.parseInt(flags, 16) & 1) === 1,
    ...(state !== undefined && state.length > 0 && { tracestate: state })
  };
}

/** Formats a W3C `traceparent` (version 00). */
export function formatTraceparent(context: {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled?: boolean;
}): string {
  const flags = context.sampled === false ? "00" : "01";
  return `00-${context.traceId}-${context.spanId}-${flags}`;
}

/**
 * `params` with `traceparent` (and `tracestate`) in its `_meta`, keeping
 * every other `_meta` key the caller set. `params` itself is not changed.
 */
export function withTraceContext(
  params: unknown,
  context: McpTraceContext
): Record<string, unknown> {
  const base = isRecord(params) ? params : {};
  const meta = isRecord(base._meta) ? base._meta : {};
  const next: Record<string, unknown> = {
    ...meta,
    [McpMetaKeys.Traceparent]: formatTraceparent(context)
  };

  if (context.tracestate !== undefined) {
    next[McpMetaKeys.Tracestate] = context.tracestate;
  } else {
    delete next[McpMetaKeys.Tracestate];
  }

  return { ...base, _meta: next };
}

// ------------------------------------------------------------- requests

/** A JSON-RPC request or notification. */
export type McpRequestMessage = {
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
};

/** A peer's name and version, from `clientInfo` or `serverInfo`. */
export type McpPeer = {
  readonly name?: string;
  readonly version?: string;
};

/** How the message travelled, as OTel's `network.*` attributes say it. */
export type McpNetwork = {
  /** `tcp`, `pipe`, … */
  readonly transport?: string;
  /** `http`, … */
  readonly protocolName?: string;
  readonly protocolVersion?: string;
};

/** What a span knows besides the message. */
export type McpSpanContext = {
  readonly kind: McpSpanKind;
  readonly sessionId?: string;
  /** The negotiated version, or the version the transport states. */
  readonly protocolVersion?: string;
  readonly client?: McpPeer;
  readonly server?: McpPeer;
  readonly network?: McpNetwork;
  /** Client side: the server's host name and port, from its URL. */
  readonly serverAddress?: string;
  readonly serverPort?: number;
  /**
   * Server side: the request's `User-Agent`, recorded only when the request
   * names no client, as a 2025-era client's requests after `initialize` do.
   */
  readonly userAgent?: string;
  /**
   * Server side: whether a tool or prompt of this name is registered, or
   * `undefined` when the server can't say (a low-level `Server`). A name a
   * client sends is client-chosen text, so it's recorded only once it's
   * known to name a handler.
   */
  readonly isRegistered?: (
    kind: "tool" | "prompt",
    name: string
  ) => boolean | undefined;
};

/** The target a span is named for. */
export type McpTarget = {
  readonly kind: "tool" | "prompt";
  readonly name: string;
  /** Recorded now, never, or once the outcome shows the server knew it. */
  readonly recorded: "yes" | "no" | "pending";
};

/** A span for one request or notification, before it ends. */
export type McpRequestSpan = {
  readonly kind: McpSpanKind;
  /** The span name: `{mcp.method.name} {target}`, or the method alone. */
  readonly name: string;
  /** The method as recorded: `_OTHER` for a method a server doesn't know. */
  readonly method: string;
  readonly target?: McpTarget;
  readonly attributes: McpSpanAttributes;
  /** The caller's trace context, from `params._meta.traceparent`. */
  readonly parent?: McpTraceContext;
  /** `tools/call` arguments, for `gen_ai.tool.call.arguments`. */
  readonly toolArguments?: unknown;
};

/** Describes the span for `message`, a request or notification. */
export function describeRequest(
  message: McpRequestMessage,
  context: McpSpanContext
): McpRequestSpan {
  const server = context.kind === "server";
  const params = isRecord(message.params) ? message.params : undefined;
  const meta = isRecord(params?._meta) ? params._meta : undefined;

  // A server records only the methods the specification defines: any other
  // name is client-chosen text.
  const known = KNOWN_METHODS.has(message.method);
  const method = server && !known ? OTHER_METHOD : message.method;

  const attributes: McpSpanAttributes = {
    [McpAttributes.MethodName]: method
  };

  if (message.id !== undefined && message.id !== null) {
    attributes[McpAttributes.JsonRpcRequestId] = String(message.id).slice(
      0,
      MAX_REQUEST_ID_LENGTH
    );
  }

  const protocolVersion = protocolVersionOf(message, meta, context);
  if (protocolVersion !== undefined) {
    attributes[McpAttributes.ProtocolVersion] = protocolVersion;
  }

  if (context.sessionId !== undefined && context.sessionId !== "") {
    attributes[McpAttributes.SessionId] = context.sessionId;
  }

  const client =
    peerOf(meta?.[McpMetaKeys.ClientInfo]) ??
    (message.method === "initialize"
      ? peerOf(params?.clientInfo)
      : undefined) ??
    context.client;
  setPeer(attributes, "client", client);
  if (client === undefined && context.userAgent !== undefined) {
    attributes[McpAttributes.UserAgentOriginal] = context.userAgent.slice(
      0,
      MAX_USER_AGENT_LENGTH
    );
  }
  setPeer(attributes, "server", context.server);
  setNetwork(attributes, context.network);

  if (context.serverAddress !== undefined) {
    attributes[McpAttributes.ServerAddress] = context.serverAddress;
  }

  if (context.serverPort !== undefined) {
    attributes[McpAttributes.ServerPort] = context.serverPort;
  }

  if (method === "tools/call") {
    attributes[McpAttributes.GenAIOperationName] = "execute_tool";
  }

  if (RESOURCE_URI_METHODS.has(method) && typeof params?.uri === "string") {
    attributes[McpAttributes.ResourceUri] = safeUri(params.uri);
  }

  const target = targetOf(method, params, context);
  if (target?.recorded === "yes") {
    attributes[targetAttribute(target)] = target.name;
  }

  const parent = parseTraceparent(
    meta?.[McpMetaKeys.Traceparent],
    meta?.[McpMetaKeys.Tracestate]
  );

  return {
    kind: context.kind,
    name: spanName(method, target?.recorded === "yes" ? target : undefined),
    method,
    ...(target !== undefined && { target }),
    attributes,
    ...(parent !== undefined && { parent }),
    ...(method === "tools/call" &&
      params?.arguments !== undefined && { toolArguments: params.arguments })
  };
}

function protocolVersionOf(
  message: McpRequestMessage,
  meta: Record<string, unknown> | undefined,
  context: McpSpanContext
): string | undefined {
  const params = isRecord(message.params) ? message.params : undefined;
  const stated =
    meta?.[McpMetaKeys.ProtocolVersion] ??
    (message.method === "initialize" ? params?.protocolVersion : undefined);
  const candidate =
    typeof stated === "string" ? stated : context.protocolVersion;

  if (candidate === undefined) {
    return undefined;
  }

  // A client records the version it asked for; a server only one it knows.
  if (context.kind === "server" && !KNOWN_PROTOCOL_VERSIONS.has(candidate)) {
    return undefined;
  }

  return candidate;
}

function targetOf(
  method: string,
  params: Record<string, unknown> | undefined,
  context: McpSpanContext
): McpTarget | undefined {
  const kind =
    method === "tools/call"
      ? "tool"
      : method === "prompts/get"
        ? "prompt"
        : undefined;
  if (kind === undefined || typeof params?.name !== "string") {
    return undefined;
  }

  // Recorded names are capped whatever a server answers; the registry is
  // asked with the name as sent.
  const name = params.name.slice(0, MAX_PEER_FIELD);
  if (context.kind === "client") {
    return { kind, name, recorded: "yes" };
  }

  const registered = safeRegistered(context, kind, params.name);
  if (registered === undefined) {
    return { kind, name, recorded: "pending" };
  }

  return { kind, name, recorded: registered ? "yes" : "no" };
}

function safeRegistered(
  context: McpSpanContext,
  kind: "tool" | "prompt",
  name: string
): boolean | undefined {
  try {
    return context.isRegistered?.(kind, name);
  } catch {
    return undefined;
  }
}

function targetAttribute(target: McpTarget): string {
  return target.kind === "tool"
    ? McpAttributes.GenAIToolName
    : McpAttributes.GenAIPromptName;
}

function spanName(method: string, target: McpTarget | undefined): string {
  return target === undefined ? method : `${method} ${target.name}`;
}

// ------------------------------------------------------------- outcomes

/** How a request ended. */
export type McpResponse =
  | { readonly type: "result"; readonly result: unknown }
  | {
      readonly type: "error";
      readonly code: number;
      readonly message?: string;
    }
  /** An exception, or the connection closing before a response. */
  | { readonly type: "failed"; readonly error: unknown }
  | { readonly type: "timeout" }
  /**
   * The caller cancelled the request (`notifications/cancelled`, an abort)
   * or went away before a response. `reason` is the `error.type`; default
   * `cancelled`.
   */
  | { readonly type: "cancelled"; readonly reason?: string }
  /** HTTP 401 or 403 before the request reached a handler. */
  | { readonly type: "auth_failed"; readonly status: number };

/** What a span ends with. */
export type McpSpanEnd = {
  /** The span name, which drops a target the outcome shows was unknown. */
  readonly name: string;
  readonly attributes: McpSpanAttributes;
  readonly outcome: McpOutcome;
  /** Set when the span's status is an error. */
  readonly error?: { readonly type: string; readonly message?: string };
  /** The `tools/call` result, for `gen_ai.tool.call.result`. */
  readonly toolResult?: unknown;
};

/** Describes how `span` ends, given its response. */
export function describeResponse(
  span: McpRequestSpan,
  response: McpResponse
): McpSpanEnd {
  const attributes: McpSpanAttributes = {};
  const outcome = outcomeOf(span, response);
  attributes[McpAttributes.Outcome] = outcome;

  let error: McpSpanEnd["error"];

  if (response.type === "result") {
    // Counted without serializing: the result may never be recorded.
    const size = jsonSize(response.result);
    if (size !== undefined) {
      attributes[McpAttributes.ResponseSize] = size;
    }

    if (span.method === "initialize") {
      setNegotiated(attributes, span, response.result);
    }

    // The conventions record an `isError` result as `_OTHER`; the outcome
    // says it was the tool's error.
    if (outcome === "tool_error") {
      error = { type: OTHER_ERROR };
    }
  }

  if (response.type === "error") {
    attributes[McpAttributes.RpcStatusCode] = String(response.code);
    attributes[McpAttributes.ResponseSize] =
      jsonSize({ code: response.code, message: response.message }) ?? 0;

    // Caller faults aren't the receiver's errors; a client still failed.
    if (span.kind === "client" || outcome !== "invalid_request") {
      error = { type: String(response.code), message: response.message };
    }
  }

  if (response.type === "failed") {
    error = {
      type: errorTypeOf(response.error),
      message: messageOf(response.error)
    };
  }

  if (response.type === "timeout") {
    error = { type: "timeout" };
  }

  if (response.type === "auth_failed") {
    attributes[McpAttributes.HttpResponseStatusCode] = response.status;
  }

  if (error !== undefined) {
    attributes[McpAttributes.ErrorType] = error.type;
  }

  // A cancelled request isn't an error, but says why it has no result.
  if (response.type === "cancelled") {
    attributes[McpAttributes.ErrorType] = response.reason ?? "cancelled";
  }

  const target = span.target;
  const recordTarget =
    target !== undefined &&
    (target.recorded === "yes" ||
      (target.recorded === "pending" && recognised(response)));
  if (target !== undefined && recordTarget && target.recorded === "pending") {
    attributes[targetAttribute(target)] = target.name;
  }

  return {
    name: spanName(span.method, recordTarget ? target : undefined),
    attributes,
    outcome,
    ...(error !== undefined && { error }),
    ...(span.method === "tools/call" &&
      response.type === "result" && { toolResult: response.result })
  };
}

/** The outcome of `response` to `span`'s request. */
export function outcomeOf(
  span: Pick<McpRequestSpan, "method">,
  response: McpResponse
): McpOutcome {
  switch (response.type) {
    case "result": {
      const isError =
        isRecord(response.result) && response.result.isError === true;
      return span.method === "tools/call" && isError ? "tool_error" : "success";
    }
    case "error": {
      return INVALID_REQUEST_CODES.has(response.code)
        ? "invalid_request"
        : "server_error";
    }
    case "auth_failed": {
      return "auth_failed";
    }
    case "cancelled": {
      return "cancelled";
    }
    default: {
      return "server_error";
    }
  }
}

/**
 * Whether a server's handler answered and so knew the target. An unknown
 * tool or prompt answers invalid params (or method not found).
 */
function recognised(response: McpResponse): boolean {
  // A server can answer an unknown tool with an `isError` result, as
  // McpServer itself does: only a result that isn't one shows it knew it.
  if (response.type === "result") {
    return !(isRecord(response.result) && response.result.isError === true);
  }

  return (
    response.type === "error" &&
    response.code !== INVALID_PARAMS &&
    response.code !== METHOD_NOT_FOUND
  );
}

function setNegotiated(
  attributes: McpSpanAttributes,
  span: McpRequestSpan,
  result: unknown
): void {
  if (!isRecord(result)) return;

  if (typeof result.protocolVersion === "string") {
    attributes[McpAttributes.ProtocolVersion] = result.protocolVersion;
  }

  if (span.kind === "client") {
    setPeer(attributes, "server", peerOf(result.serverInfo));
  }
}

/**
 * `error.type` for an exception: its class name, which the developer chose
 * and is bounded, or `_OTHER` for a thrown value that isn't an `Error`.
 */
export function errorTypeOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return OTHER_ERROR;
  }

  const className = error.constructor?.name;
  const name =
    typeof className === "string" && className !== "" && className !== "Error"
      ? className
      : error.name;

  return typeof name === "string" && name !== ""
    ? name.slice(0, MAX_PEER_FIELD)
    : OTHER_ERROR;
}

function messageOf(error: unknown): string | undefined {
  try {
    if (typeof error === "string") {
      return error;
    }

    if (error instanceof Error) {
      return error.message;
    }
  } catch {
    // A throwing message getter must not stop the span ending.
  }

  return undefined;
}

// --------------------------------------------------------------- helpers

/** Reads a `clientInfo` or `serverInfo`. */
export function peerOf(value: unknown): McpPeer | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const name = boundedString(value.name);
  const version = boundedString(value.version);
  if (name === undefined && version === undefined) {
    return undefined;
  }

  return {
    ...(name !== undefined && { name }),
    ...(version !== undefined && { version })
  };
}

function setPeer(
  attributes: McpSpanAttributes,
  side: "client" | "server",
  peer: McpPeer | undefined
): void {
  if (peer === undefined) return;

  const keys =
    side === "client"
      ? [McpAttributes.ClientName, McpAttributes.ClientVersion]
      : [McpAttributes.ServerName, McpAttributes.ServerVersion];
  const name = boundedString(peer.name);
  const version = boundedString(peer.version);

  if (name !== undefined) {
    attributes[keys[0]] = name;
  }

  if (version !== undefined) {
    attributes[keys[1]] = version;
  }
}

function setNetwork(
  attributes: McpSpanAttributes,
  network: McpNetwork | undefined
): void {
  if (network === undefined) return;

  if (network.transport !== undefined) {
    attributes[McpAttributes.NetworkTransport] = network.transport;
  }

  if (network.protocolName !== undefined) {
    attributes[McpAttributes.NetworkProtocolName] = network.protocolName;
  }

  if (network.protocolVersion !== undefined) {
    attributes[McpAttributes.NetworkProtocolVersion] = network.protocolVersion;
  }
}

function boundedString(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }

  return value.length > MAX_PEER_FIELD ? value.slice(0, MAX_PEER_FIELD) : value;
}

/**
 * `uri` without anything that can carry credentials: its user name and
 * password, query and fragment, and its whole authority when what's left
 * of it still isn't a plain host and port. Cut to `MAX_URI_LENGTH`. Losing
 * detail is fine; recording part of a password isn't.
 */
export function safeUri(uri: string): string {
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(uri)?.[0];
  if (scheme === undefined || !uri.startsWith("//", scheme.length)) {
    // No authority (`file:///…`, `urn:…`, a bare path): only the query
    // and fragment can hold secrets.
    return withoutQuery(uri).slice(0, MAX_URI_LENGTH);
  }

  let rest = uri.slice(scheme.length + 2);
  // A password can hold `@`, `/`, `?` or `#`: the last `@` ends the user
  // info, unless what comes before it is a plain host, as in
  // `https://h.example/@alice`.
  const at = rest.lastIndexOf("@");
  if (at !== -1 && hasUserInfo(rest.slice(0, at))) {
    rest = rest.slice(at + 1);
  }

  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const path = end === -1 ? "" : withoutQuery(rest.slice(end));
  const host = PLAIN_AUTHORITY.test(authority) ? authority : "";

  return `${scheme}//${host}${path}`.slice(0, MAX_URI_LENGTH);
}

/** A host, IPv4 or bracketed IPv6 address, with an optional port. */
const PLAIN_AUTHORITY = /^(?:[a-z0-9._~%-]*|\[[0-9a-f:.]+\])(?::\d*)?$/i;

/** Whether the text before an authority's last `@` is user info. */
function hasUserInfo(beforeAt: string): boolean {
  const end = beforeAt.search(/[/?#]/);
  if (end === -1) {
    return true;
  }

  // `host/…@…` or `host:port/…@…` is a path holding `@`; anything else
  // before the first `/` (`user:pa/ss`) is a password holding `/`.
  return !PLAIN_AUTHORITY.test(beforeAt.slice(0, end));
}

const WHITESPACE = /\s/g;

function withoutQuery(text: string): string {
  const end = text.search(/[?#]/);
  return end === -1 ? text : text.slice(0, end);
}

/**
 * `text` with every URI in it made safe, as `safeUri` makes one: from its
 * scheme to the next whitespace, quotes and all, so a quote in a password
 * can't end the URI early. Linear in the length of `text`.
 */
export function scrubText(text: string): string {
  let result = "";
  let copied = 0;
  let from = 0;

  for (;;) {
    const separator = text.indexOf("://", from);
    if (separator === -1) break;

    let start = separator;
    while (start > copied && /[a-z0-9+.-]/i.test(text[start - 1])) {
      start--;
    }
    while (start < separator && !/[a-z]/i.test(text[start])) {
      start++;
    }

    WHITESPACE.lastIndex = separator;
    const end = WHITESPACE.exec(text)?.index ?? text.length;
    from = end;
    if (start === separator) continue;

    result += text.slice(copied, start) + safeUri(text.slice(start, end));
    copied = end;
  }

  return result + text.slice(copied);
}

/**
 * UTF-8 bytes of `JSON.stringify(value)`, counted without building the
 * string. `undefined` for a value JSON can't represent (a cycle, a BigInt).
 */
export function jsonSize(value: unknown): number | undefined {
  try {
    return sizeOf(value, new Set());
  } catch {
    return undefined;
  }
}

function sizeOf(value: unknown, seen: Set<object>): number {
  if (value === null) {
    return 4;
  }

  switch (typeof value) {
    case "string":
      return stringSize(value);
    case "number":
      return Number.isFinite(value) ? String(value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "bigint":
      throw new TypeError("BigInt");
    case "object":
      break;
    default:
      // A top-level function or undefined serializes to nothing.
      return 0;
  }

  const object = value as { toJSON?: unknown };
  if (typeof object.toJSON === "function") {
    return sizeOf((object.toJSON as () => unknown)(), seen);
  }

  if (seen.has(object)) {
    throw new TypeError("cycle");
  }
  seen.add(object);

  let size = 2;
  if (Array.isArray(object)) {
    object.forEach((item, index) => {
      const skipped = item === undefined || typeof item === "function";
      size += (index > 0 ? 1 : 0) + (skipped ? 4 : sizeOf(item, seen));
    });
  } else {
    let first = true;
    for (const [key, item] of Object.entries(object)) {
      if (
        item === undefined ||
        typeof item === "function" ||
        typeof item === "symbol"
      ) {
        continue;
      }

      size += (first ? 0 : 1) + stringSize(key) + 1 + sizeOf(item, seen);
      first = false;
    }
  }

  seen.delete(object);
  return size;
}

/** Bytes of `text` as a JSON string, quotes included. */
function stringSize(text: string): number {
  // Most text has nothing to escape: one scan, no per-character loop. (A
  // C1 control matches too, and only costs the exact count below.)
  if (!/["\\\p{Cc}]/u.test(text)) {
    return utf8Length(text) + 2;
  }

  let extra = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      extra += 1;
    } else if (code < 0x20) {
      // \b \t \n \f \r take two bytes; other control characters \u00XX six.
      extra +=
        code === 8 || code === 9 || code === 10 || code === 12 || code === 13
          ? 1
          : 5;
    }
  }

  return utf8Length(text) + extra + 2;
}

const encoder = new TextEncoder();

/** UTF-8 bytes of `text`. */
export function utf8Length(text: string): number {
  // ASCII text, the common case, is one byte per UTF-16 unit.
  if (!/[\u0080-\uffff]/.test(text)) {
    return text.length;
  }

  return encoder.encode(text).length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
