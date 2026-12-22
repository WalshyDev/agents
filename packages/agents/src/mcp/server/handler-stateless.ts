import { AsyncLocalStorage } from "node:async_hooks";
import {
  createMcpHandler as createSdkMcpHandler,
  hostHeaderValidationResponse,
  isLegacyRequest,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  type AuthInfo,
  type CreateMcpHandlerOptions as SdkCreateMcpHandlerOptions,
  type McpHandlerRequestOptions,
  type McpServerFactory,
  type ServerNotifier
} from "@modelcontextprotocol/server";
import {
  getVerifiedOAuthAuthInfo,
  runWithAuthContext,
  type McpAuthContext
} from "./auth-context";
import { internalErrorResponse, reportHandlerError } from "./handler-errors";
import { discardProbe, firstMessage, messageOf, probeOf } from "./trace-auth";
import { createLegacyCompatibilityRequestHandler } from "./handler-legacy-compat";
import type { CORSOptions } from "../types";
import {
  resolveMcpTracer,
  workerEnv,
  type McpTracer,
  type McpTracingSetting
} from "../../observability/mcp-tracing/recorder";
import {
  HTTP_NETWORK,
  instrumentNextConnect,
  markMcpHandled,
  recordAuthFailure
} from "../../observability/mcp-tracing/server";

export interface CreateStatelessMcpHandlerOptions extends Omit<
  SdkCreateMcpHandlerOptions,
  "bus"
> {
  /**
   * How the server records MCP spans: where they go, and which tool
   * arguments and results to record (`McpTracingOptions`), or `false` for
   * none. Default: `env.OTLP`, when the Worker has an `otlp` binding named
   * `OTLP`, recording arguments and results.
   */
  mcpTracing?: McpTracingSetting;
  /** Exact pathname handled by this Worker wrapper. @default "/mcp" */
  route?: string;
  /** CORS headers applied by the Worker wrapper. Pass `false` to disable. */
  corsOptions?: CORSOptions | false;
  /**
   * Restrict `Host` headers to these hostnames. Localhost and `workers.dev`
   * endpoints receive matching defaults; custom domains rely on Cloudflare
   * routing unless this option is set.
   */
  allowedHostnames?: string[];
  /**
   * Restrict present browser `Origin` headers to these hostnames. Requests
   * without an Origin (including non-browser MCP clients) remain valid. The
   * default includes localhost-class Origins, the endpoint's `workers.dev`
   * hostname, and a concrete `corsOptions.origin` hostname. Pass `"*"` only
   * when equivalent Origin validation runs in trusted middleware upstream.
   */
  allowedOriginHostnames?: string[] | "*";
  /** Application props exposed through {@link getMcpAuthContext}. */
  authContext?: McpAuthContext;
}

/** Options for one request through `handler.fetch()`. */
export type StatelessMcpHandlerRequestOptions = McpHandlerRequestOptions & {
  /**
   * The request's execution context. MCP tracing passes its spans to
   * `ctx.waitUntil()` so they are exported after the response; without it,
   * a span that ends after the response may be lost.
   */
  ctx?: ExecutionContext;
};

export type StatelessMcpHandler = {
  (request: Request, env: unknown, ctx: ExecutionContext): Promise<Response>;
  /**
   * Serves one request: `fetch(request, env, ctx)`, as a Worker or an
   * `OAuthProvider` calls it, or `fetch(request, options)`. MCP tracing
   * needs the execution context (`ctx`) to export spans after the response.
   */
  fetch(
    request: Request,
    options?: StatelessMcpHandlerRequestOptions
  ): Promise<Response>;
  fetch(
    request: Request,
    env: unknown,
    ctx: ExecutionContext
  ): Promise<Response>;
  notify: ServerNotifier;
};

export type StatelessMcpServerInput = McpServerFactory;

/** The tracing of the request a handler is serving. */
type RequestTrace = {
  readonly tracer: McpTracer;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Whether the server recorded a span for the request. */
  recorded: boolean;
};

const DEFAULT_CORS_OPTIONS: Required<CORSOptions> = {
  origin: "*",
  headers:
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  methods: "GET, POST, DELETE, OPTIONS",
  exposeHeaders: "mcp-session-id",
  maxAge: 86400
};

function corsHeaders(options: CORSOptions = {}): Headers {
  const merged = { ...DEFAULT_CORS_OPTIONS, ...options };
  return new Headers({
    "Access-Control-Allow-Headers": merged.headers,
    "Access-Control-Allow-Methods": merged.methods,
    "Access-Control-Allow-Origin": merged.origin,
    "Access-Control-Expose-Headers": merged.exposeHeaders,
    "Access-Control-Max-Age": String(merged.maxAge)
  });
}

function withCors(response: Response, options: CORSOptions | false): Response {
  const headers = new Headers(response.headers);
  if (options === false) {
    for (const name of Array.from(headers.keys())) {
      if (name.toLowerCase().startsWith("access-control-")) {
        headers.delete(name);
      }
    }
  } else {
    for (const [name, value] of corsHeaders(options)) {
      headers.set(name, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function wrapResponseBodyWithAuthContext(
  response: Response,
  authContext: McpAuthContext | undefined
): Response {
  if (!authContext || !response.body) return response;

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      return runWithAuthContext(authContext, async () => {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          controller.error(error);
        }
      });
    },
    cancel(reason) {
      return runWithAuthContext(authContext, () => reader.cancel(reason));
    }
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

export function createStatelessMcpHandler(
  factory: StatelessMcpServerInput,
  options: CreateStatelessMcpHandlerOptions = {}
): StatelessMcpHandler {
  const optionRecord = options as Record<string, unknown>;
  if (optionRecord.bus !== undefined) {
    throw new TypeError(
      'createMcpHandler option "bus" is not exposed by the Agents SDK.'
    );
  }
  const legacyOnlyOption = [
    "transport",
    "storage",
    "sessionIdGenerator",
    "onsessioninitialized",
    "onsessionclosed",
    "enableJsonResponse",
    "eventStore",
    "allowedHosts",
    "allowedOrigins",
    "enableDnsRebindingProtection",
    "retryInterval"
  ].find((key) => optionRecord[key] !== undefined);
  if (legacyOnlyOption) {
    throw new TypeError(
      `createMcpHandler option "${legacyOnlyOption}" is only supported with an MCP SDK v1 server. The managed SDK v2 handler is stateless; remove this option or keep the v1 server during migration.`
    );
  }

  const {
    route = "/mcp",
    corsOptions = {},
    allowedHostnames,
    allowedOriginHostnames,
    authContext,
    legacy = "stateless",
    mcpTracing,
    ...sdkOptions
  } = options;

  // Each request's server instance records the request's span on the
  // transport the SDK connects it to.
  const requestTraces = new AsyncLocalStorage<RequestTrace>();
  const tracedFactory: McpServerFactory = async (context) => {
    const product = await factory(context);
    const trace = requestTraces.getStore();

    if (trace !== undefined) {
      instrumentNextConnect(product, {
        tracer: () => trace.tracer,
        network: HTTP_NETWORK,
        waitUntil: () => trace.waitUntil,
        onSpan: () => {
          trace.recorded = true;
        }
      });
    }

    return product;
  };

  const sdkHandler = createSdkMcpHandler(tracedFactory, {
    ...sdkOptions,
    legacy: "reject"
  });
  const legacyCompatibilityHandler =
    legacy === "stateless"
      ? createLegacyCompatibilityRequestHandler(tracedFactory, {
          keepAliveMs: sdkOptions.keepAliveMs,
          onerror: sdkOptions.onerror
        })
      : undefined;

  const serve = async (
    request: Request,
    requestOptions?: McpHandlerRequestOptions,
    workerCtx?: ExecutionContext,
    env: unknown = workerEnv(),
    flushCtx: ExecutionContext | undefined = workerCtx
  ): Promise<Response> => {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname !== route) {
      return withCors(new Response("Not Found", { status: 404 }), corsOptions);
    }

    // `traceMcpAuth` records refusals only for requests that never got here.
    markMcpHandled(flushCtx);

    // The SDK app factories can distinguish their bind address from an
    // attacker-controlled Host header. A bare Worker cannot. Use defaults we
    // can establish independently: localhost-class names, a standard
    // workers.dev route, and any concrete CORS Origin the application chose.
    // Custom-domain deployments can provide explicit Host and Origin lists.
    const localEndpoint = localhostAllowedHostnames().includes(
      requestUrl.hostname
    );
    const workersDevEndpoint = requestUrl.hostname.endsWith(".workers.dev");
    const acceptedHostnames =
      allowedHostnames ??
      (localEndpoint
        ? localhostAllowedHostnames()
        : workersDevEndpoint
          ? [requestUrl.hostname]
          : undefined);
    const hostRejection = acceptedHostnames
      ? hostHeaderValidationResponse(request, acceptedHostnames)
      : undefined;
    if (hostRejection) {
      return withCors(hostRejection, corsOptions);
    }
    if (allowedOriginHostnames !== "*") {
      let acceptedOriginHostnames = allowedOriginHostnames;
      if (acceptedOriginHostnames === undefined) {
        const defaults = new Set(localhostAllowedOrigins());
        if (workersDevEndpoint) defaults.add(requestUrl.hostname);
        if (corsOptions !== false && corsOptions.origin !== undefined) {
          try {
            const configuredOrigin = new URL(corsOptions.origin);
            if (
              (configuredOrigin.protocol === "http:" ||
                configuredOrigin.protocol === "https:") &&
              configuredOrigin.hostname
            ) {
              defaults.add(configuredOrigin.hostname);
            }
          } catch {
            // A wildcard or malformed CORS value does not expand the allowlist.
          }
        }
        acceptedOriginHostnames = [...defaults];
      }
      const originRejection = originValidationResponse(
        request,
        acceptedOriginHostnames ?? []
      );
      if (originRejection) {
        return withCors(originRejection, corsOptions);
      }
    }

    if (request.method === "OPTIONS" && corsOptions !== false) {
      return new Response(null, { headers: corsHeaders(corsOptions) });
    }

    const legacyRequest =
      legacyCompatibilityHandler !== undefined &&
      (await isLegacyRequest(request, requestOptions?.parsedBody));

    // The SDK reads the body; a small copy names a request it refuses.
    let probe: Body | undefined;

    try {
      const verified = workerCtx
        ? getVerifiedOAuthAuthInfo(workerCtx)
        : undefined;
      const explicitAuthInfo = requestOptions?.authInfo;
      if (
        verified &&
        explicitAuthInfo &&
        explicitAuthInfo.clientId !== verified.authInfo.clientId
      ) {
        throw new TypeError("Conflicting verified OAuth client identity");
      }

      const authInfo: AuthInfo | undefined =
        explicitAuthInfo ?? verified?.authInfo;
      const resolvedAuthContext =
        authContext ??
        (verified
          ? { props: verified.props }
          : workerCtx?.props && Object.keys(workerCtx.props).length > 0
            ? { props: workerCtx.props as Record<string, unknown> }
            : undefined);
      const upstreamOptions: McpHandlerRequestOptions | undefined =
        requestOptions || authInfo
          ? { ...requestOptions, ...(authInfo && { authInfo }) }
          : undefined;
      const trace = traceFor(mcpTracing, env, flushCtx);
      if (trace !== undefined && requestOptions?.parsedBody === undefined) {
        probe = probeOf(request);
      }

      const handle = async () => {
        if (legacyRequest && legacyCompatibilityHandler) {
          return legacyCompatibilityHandler.fetch(request, upstreamOptions);
        }
        return sdkHandler.fetch(request, upstreamOptions);
      };
      const invoke = () =>
        trace === undefined ? handle() : requestTraces.run(trace, handle);
      const response = resolvedAuthContext
        ? await runWithAuthContext(resolvedAuthContext, invoke)
        : await invoke();

      // A request refused for its credentials or scopes never reached a
      // server. The SDK has read the body by then, so the copy is ready.
      if (
        trace !== undefined &&
        !trace.recorded &&
        (response.status === 401 || response.status === 403)
      ) {
        const parsedBody = requestOptions?.parsedBody;
        const message =
          parsedBody === undefined
            ? await messageOf(probe)
            : firstMessage(parsedBody);

        recordAuthFailure(trace.tracer, request, response.status, {
          network: HTTP_NETWORK,
          waitUntil: trace.waitUntil,
          message
        });
      }

      return withCors(
        wrapResponseBodyWithAuthContext(response, resolvedAuthContext),
        corsOptions
      );
    } catch (error) {
      reportHandlerError(sdkOptions.onerror, error);
      return withCors(internalErrorResponse(), corsOptions);
    } finally {
      discardProbe(probe);
    }
  };

  const callable = (request: Request, env: unknown, ctx: ExecutionContext) =>
    serve(request, undefined, ctx, env);
  const fetch = (
    request: Request,
    envOrOptions?: unknown,
    executionCtx?: ExecutionContext
  ) => {
    // Called as a Worker's fetch, such as by `OAuthProvider`.
    if (isExecutionContext(executionCtx)) {
      return serve(request, undefined, executionCtx, envOrOptions);
    }

    const requestOptions = envOrOptions as
      | StatelessMcpHandlerRequestOptions
      | undefined;
    const { ctx, ...upstream } = requestOptions ?? {};
    return serve(
      request,
      requestOptions === undefined ? undefined : upstream,
      undefined,
      workerEnv(),
      ctx
    );
  };

  return Object.assign(callable, {
    fetch,
    notify: sdkHandler.notify
  }) as StatelessMcpHandler;
}

function isExecutionContext(value: unknown): value is ExecutionContext {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { waitUntil?: unknown }).waitUntil === "function"
  );
}

/**
 * The tracing for one request, with a tracer of its own: no request sends,
 * or waits on, another's spans. `undefined` when MCP tracing is off.
 */
function traceFor(
  options: McpTracingSetting | undefined,
  env: unknown,
  workerCtx: ExecutionContext | undefined
): RequestTrace | undefined {
  let tracer: McpTracer | undefined;
  try {
    tracer = resolveMcpTracer(options, env);
  } catch (error) {
    console.warn(
      "agents: MCP tracing is misconfigured and was skipped:",
      error
    );
  }

  if (tracer === undefined) {
    return undefined;
  }

  return {
    tracer,
    waitUntil: workerCtx && ((promise) => workerCtx.waitUntil(promise)),
    recorded: false
  };
}
