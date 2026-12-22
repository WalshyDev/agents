import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  RESTORE_REQUEST_ID,
  WorkerTransport,
  type WorkerTransportOptions
} from "./worker-transport";
import { runWithAuthContext, type McpAuthContext } from "./auth-context";
import {
  resolveMcpTracer,
  type McpTracer,
  type McpTracingSetting
} from "../../observability/mcp-tracing/recorder";
import {
  HTTP_NETWORK,
  instrumentServerTransport,
  markMcpHandled
} from "../../observability/mcp-tracing/server";

/** Options for the retained SDK v1, sessionful handler. */
export interface CreateLegacyMcpHandlerOptions extends WorkerTransportOptions {
  /**
   * How the server records MCP spans (`McpTracingOptions`), or `false` for
   * none. Default: `env.OTLP`, when bound, recording tool arguments and
   * results.
   */
  mcpTracing?: McpTracingSetting;
  /** Exact route handled by this handler. @default "/mcp" */
  route?: string;
  /** Application props exposed through {@link getMcpAuthContext}. */
  authContext?: McpAuthContext;
  /** Pre-created sessionful transport. */
  transport?: WorkerTransport;
}

export type CreateMcpHandlerOptions = CreateLegacyMcpHandlerOptions;

export type LegacyMcpHandler = (
  request: Request,
  env: unknown,
  ctx: ExecutionContext
) => Promise<Response>;

/**
 * Create a sessionful Legacy MCP handler backed by SDK v1.
 *
 * New Stateless servers should use `createMcpHandler` from
 * `agents/mcp/server` instead.
 */
export function createLegacyMcpHandler(
  server: McpServer | Server,
  options: CreateLegacyMcpHandlerOptions = {}
): LegacyMcpHandler {
  const route = options.route ?? "/mcp";
  const {
    route: _route,
    authContext,
    transport: providedTransport,
    mcpTracing,
    ...transportOptions
  } = options;
  // The transport outlives a request. Each request records through a tracer
  // of its own, read from here, so no request sends another's spans.
  const checkedTransports = new WeakSet<WorkerTransport>();
  const tracedTransports = new WeakSet<WorkerTransport>();
  const requestTrace = new AsyncLocalStorage<{
    readonly tracer: McpTracer | undefined;
    readonly waitUntil: (promise: Promise<unknown>) => void;
  }>();

  return async (
    request: Request,
    env: unknown,
    ctx: ExecutionContext
  ): Promise<Response> => {
    const url = new URL(request.url);
    if (route && url.pathname !== route) {
      return new Response("Not Found", { status: 404 });
    }

    markMcpHandled(ctx);

    const transport =
      providedTransport ?? new WorkerTransport(transportOptions);
    const resolvedAuthContext =
      authContext ??
      (ctx.props && Object.keys(ctx.props).length > 0
        ? { props: ctx.props as Record<string, unknown> }
        : undefined);

    // A supplied sessionful transport may already be connected. A newly
    // created transport must never attach to a server owned by another
    // session/request.
    if (!transport.started) {
      const isServerConnected =
        server instanceof McpServer
          ? server.isConnected()
          : server.transport !== undefined;
      if (isServerConnected) {
        throw new Error(
          "Server is already connected to a transport. Create a new McpServer instance per request for stateless handlers."
        );
      }
      await server.connect(transport);
    }

    // A transport is looked at once; tracing costs nothing when it's off.
    if (!checkedTransports.has(transport)) {
      checkedTransports.add(transport);
      if (tracerFor(mcpTracing, env) !== undefined) {
        tracedTransports.add(transport);
        instrumentServerTransport(transport, {
          tracer: () => requestTrace.getStore()?.tracer,
          server,
          network: HTTP_NETWORK,
          replayed: (message) =>
            (message as { id?: unknown }).id === RESTORE_REQUEST_ID,
          waitUntil: () => requestTrace.getStore()?.waitUntil
        });
      }
    }

    const handleRequest = () =>
      tracedTransports.has(transport)
        ? requestTrace.run(
            {
              tracer: tracerFor(mcpTracing, env),
              waitUntil: (promise) => ctx.waitUntil(promise)
            },
            () => transport.handleRequest(request)
          )
        : transport.handleRequest(request);
    try {
      return resolvedAuthContext
        ? await runWithAuthContext(resolvedAuthContext, handleRequest)
        : await handleRequest();
    } catch (error) {
      console.error("MCP handler error:", error);
      return Response.json(
        {
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message:
              error instanceof Error ? error.message : "Internal server error"
          },
          id: null
        },
        { status: 500 }
      );
    }
  };
}

/** A tracer for one request, or `undefined` when MCP tracing is off. */
function tracerFor(
  options: McpTracingSetting | undefined,
  env: unknown
): McpTracer | undefined {
  try {
    return resolveMcpTracer(options, env);
  } catch (error) {
    console.warn(
      "agents: MCP tracing is misconfigured and was skipped:",
      error
    );
    return undefined;
  }
}
