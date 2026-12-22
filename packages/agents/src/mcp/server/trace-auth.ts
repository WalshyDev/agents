import {
  resolveMcpTracer,
  type McpTracer,
  type McpTracingSetting
} from "../../observability/mcp-tracing/recorder";
import {
  HTTP_NETWORK,
  mcpHandled,
  recordAuthFailure
} from "../../observability/mcp-tracing/server";

/** A Worker handler, such as an `OAuthProvider` from `@cloudflare/workers-oauth-provider`. */
export type McpAuthHandler<Env> = {
  fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Response | Promise<Response>;
};

export type TraceMcpAuthOptions = {
  /**
   * The MCP routes, matched exactly or as a path prefix (`/sse` also
   * matches `/sse/message`). @default "/mcp"
   */
  route?: string | readonly string[];
  /**
   * Where the spans go, as for the MCP server: give the server's
   * `mcpTracing`. Default: `env.OTLP`, when bound. A refused request never
   * reached a tool, so its span records no arguments, result or error text
   * whatever the payload options say.
   */
  mcpTracing?: McpTracingSetting;
};

/** Bodies up to this size are read to name a refused request's method. */
const MAX_PROBED_BODY_BYTES = 64 * 1024;

/** How long a refusal may wait for the request body before it's returned. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Wraps the handler in front of an MCP server, usually an `OAuthProvider`,
 * so a request it refuses with HTTP 401 or 403 before the MCP server sees it
 * records an `auth_failed` MCP span. Requests the MCP server handles are
 * recorded by the server, once, and returned as soon as the handler answers.
 * A refusal waits for a small body to name the request, for at most a few
 * seconds, since a Worker can't read the request once it has responded; the
 * span is then sent in `ctx.waitUntil`. The wrapper keeps the handler's other
 * members, such as `scheduled`.
 *
 * An OAuth client's first request normally gets a 401 before it logs in, so
 * a healthy server records some `auth_failed` spans.
 *
 * ```ts
 * export default traceMcpAuth(new OAuthProvider({ apiRoute: "/mcp", ... }));
 * ```
 */
export function traceMcpAuth<Env, Handler extends McpAuthHandler<Env>>(
  handler: Handler,
  options: TraceMcpAuthOptions = {}
): Handler & {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
} {
  const routes = [options.route ?? "/mcp"].flat();
  const matches = (pathname: string) =>
    routes.some(
      (route) => pathname === route || pathname.startsWith(`${route}/`)
    );

  const fetch = async (
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> => {
    const tracer = matches(new URL(request.url).pathname)
      ? tracerFor(options, env)
      : undefined;
    if (tracer === undefined) {
      return handler.fetch(request, env, ctx);
    }

    // The handler reads the body; a small copy names a refused request.
    const probe = probeOf(request);
    const response = await handler.fetch(request, env, ctx);
    const refused =
      (response.status === 401 || response.status === 403) && !mcpHandled(ctx);

    if (!refused) {
      discardProbe(probe);
      return response;
    }

    // Read before responding: a deployed Worker can't read the request
    // stream after its response is sent ("Can't read from request stream
    // after response has been sent"), so reading it in `waitUntil` loses
    // the method and the caller's trace. The test runtime allows that read;
    // "read the body before answering" in tracing-policy.test.ts imitates
    // the refusal. Keep this read here.
    const message = await messageOf(probe);

    try {
      recordAuthFailure(tracer, request, response.status, {
        network: HTTP_NETWORK,
        message
      });
      ctx.waitUntil(tracer.flush());
    } catch (error) {
      tracer.report("auth_failure", error);
    }

    return response;
  };

  // Every other member is the handler's own, bound to it, so classes with
  // private fields (`OAuthProvider`) keep working. The proxy wraps an object
  // inheriting from the handler, so a frozen handler's `fetch` can be replaced.
  const target: object = Object.create(handler);
  return new Proxy(
    target as Handler & {
      fetch(
        request: Request,
        env: Env,
        ctx: ExecutionContext
      ): Promise<Response>;
    },
    {
      get(_target, property) {
        if (property === "fetch") {
          return fetch;
        }

        const value: unknown = Reflect.get(handler, property, handler);
        return typeof value === "function" ? value.bind(handler) : value;
      }
    }
  );
}

function tracerFor(
  options: TraceMcpAuthOptions,
  env: unknown
): McpTracer | undefined {
  try {
    return resolveMcpTracer(options.mcpTracing, env);
  } catch (error) {
    console.warn(
      "agents: MCP tracing is misconfigured and was skipped:",
      error
    );
    return undefined;
  }
}

/** A copy of a small JSON POST body, or nothing. Never throws. */
export function probeOf(request: Request): Body | undefined {
  try {
    const length = Number(request.headers.get("content-length"));
    const small =
      request.method === "POST" &&
      request.body !== null &&
      !request.bodyUsed &&
      Number.isFinite(length) &&
      length > 0 &&
      length <= MAX_PROBED_BODY_BYTES;

    return small ? request.clone() : undefined;
  } catch {
    // A body already locked or read by middleware: name the request without it.
    return undefined;
  }
}

/** The first JSON-RPC message in `probe`'s body, if it arrives in time. */
export async function messageOf(probe: Body | undefined): Promise<unknown> {
  if (probe === undefined) {
    return undefined;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body: unknown = await Promise.race([
      probe.json(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PROBE_TIMEOUT_MS);
      })
    ]);
    return firstMessage(body);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    discardProbe(probe);
  }
}

/** The first message of a JSON-RPC body, which may be a batch. */
export function firstMessage(body: unknown): unknown {
  return Array.isArray(body) ? body[0] : body;
}

/** Frees a copy `probeOf` made. Never throws. */
export function discardProbe(probe: Body | undefined): void {
  probe?.body?.cancel().catch(() => {});
}
