# Creating MCP Servers

Build an MCP server on Workers with `createMcpHandler` from `agents/mcp/server` and an MCP SDK v2 `McpServer`. The handler is stateless: every request gets a fresh server from your factory, so there is no Durable Object, session, or WebSocket to manage. It serves draft MCP `2026-07-28` and stateless 2025-era clients from the same endpoint.

## Install

```sh
pnpm add agents @modelcontextprotocol/server@^2.4.0 zod
```

`@modelcontextprotocol/server` is an optional peer dependency of `agents`, so your package manager does not install it for you. Any 2.x release from 2.4.0 works.

Upgrading a server that uses `McpAgent`? See [Upgrading an existing `McpAgent` server](#upgrading-an-existing-mcpagent-server).

## Create a server

```typescript
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer({
    name: "Hello MCP Server",
    version: "1.0.0"
  });

  server.registerTool(
    "hello",
    {
      description: "Returns a greeting message",
      inputSchema: { name: z.string().optional() }
    },
    async ({ name }) => ({
      content: [{ text: `Hello, ${name ?? "World"}!`, type: "text" }]
    })
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  }
} satisfies ExportedHandler;
```

The server is served at `/mcp` by default. `agents/mcp/server` uses `AsyncLocalStorage`, so enable `nodejs_compat`:

```typescript
// cloudflare.config.ts
import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "hello-mcp",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"]
  }
});
```

`createMcpHandler` takes a factory, not a server instance, so concurrent requests never share one `McpServer`. Create the handler once at module scope and call it for each request.

Deploy the Worker and connect any MCP client to `https://<your-worker>.workers.dev/mcp`, or run `cf dev` and point the [MCP Inspector](https://github.com/modelcontextprotocol/inspector) at `http://localhost:8787/mcp`.

## Keep state in bindings

Nothing survives between requests inside the handler. Keep data in bindings and read them from your tools with `env` from `cloudflare:workers`:

```typescript
import { env } from "cloudflare:workers";

server.registerTool(
  "readFile",
  {
    description: "Read a file from the shared bucket",
    inputSchema: { path: z.string() }
  },
  async ({ path }) => {
    const object = await env.BUCKET.get(path);
    return {
      content: [
        { type: "text", text: object ? await object.text() : "Not found" }
      ]
    };
  }
);
```

For per-user state, call an Agent from the tool. The Agent owns the data, and the MCP server stays stateless:

```typescript
import { Agent, getAgentByName } from "agents";

export class Notes extends Agent<Env, { notes: string[] }> {
  initialState = { notes: [] };

  add(note: string) {
    this.setState({ notes: [...this.state.notes, note] });
    return this.state.notes.length;
  }
}

server.registerTool(
  "addNote",
  { inputSchema: { note: z.string() } },
  async ({ note }) => {
    const userId = String(getMcpAuthContext()?.props.userId ?? "anonymous");
    const notes = await getAgentByName(env.Notes, userId);
    const count = await notes.add(note);
    return { content: [{ type: "text", text: `You have ${count} notes` }] };
  }
);
```

Bind `Notes` as a Durable Object in `cloudflare.config.ts` (an `exports.durableObject({ storage: "sqlite" })` entry and a `bindings.durableObject()` binding) and export the class from your Worker. `getMcpAuthContext()` is covered in [Authentication](#authentication).

## Handler options

```typescript
createMcpHandler(() => createServer(), {
  route: "/mcp", // exact path to handle (default: "/mcp")
  corsOptions: {
    origin: "https://app.example.com"
  },
  allowedHostnames: ["mcp.example.com"], // custom-domain Host policy
  allowedOriginHostnames: ["app.example.com"], // browser Origin policy
  authContext: { props: {} }, // optional application props override
  legacy: "stateless", // default; use "reject" to serve only Stateless clients
  responseMode: "auto" // upstream SDK response shaping
});
```

`createMcpHandler` supports the upstream SDK v2 handler options except `bus`, which the Agents SDK does not expose. Supplying `bus` throws a `TypeError`.

### Origin and Host validation

The handler validates every present `Origin` header before serving the request. It rejects malformed, opaque, and non-HTTP origins. Requests without `Origin` remain valid for non-browser MCP clients.

Its default allowlist includes localhost-class origins and the endpoint's `workers.dev` hostname. A concrete `corsOptions.origin` adds that hostname automatically. The handler also applies matching Host checks to localhost and `workers.dev` endpoints. For a custom domain with wildcard CORS, configure `allowedHostnames` and `allowedOriginHostnames` explicitly. Values are hostnames without a scheme or port, and matching ignores the Origin's scheme and port.

Pass `allowedOriginHostnames: "*"` only when equivalent Origin validation runs in trusted middleware before the handler. This disables the handler's Origin check, including malformed and opaque Origin rejection. MCP HTTP servers are required to validate browser Origins, so do not use this as an unauthenticated public-server shortcut.

### Notify clients of changes

Use the returned handler's `notify` methods, such as `handler.notify.toolsChanged()`, to publish list and resource changes. Notifications are isolate-local: they do not reach subscriptions in other Worker isolates. See the [handler notification API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/#publish-list-and-resource-changes) for the available methods.

## Trace requests

`createMcpHandler` records one OpenTelemetry span for each MCP request it serves and sends it through the `otlp` binding. To turn it on, add the binding to `cloudflare.config.ts`, and turn on the `agents` dataset in [Observability settings](https://dash.cloudflare.com?to=/:account/observability/settings):

```ts
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    // ...your existing settings
    env: {
      OTLP: bindings.otlp()
    }
  }
});
```

Each span follows the [OpenTelemetry MCP semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/mcp/README.md): it is named `tools/call search_docs`, `tools/list` and so on, and records the method, the tool or prompt, the protocol version, the client's name and version, the outcome, and the size of the response. A client that sends `traceparent` in `_meta` (as the Agents SDK MCP client does) gets the server's span in its own trace; a caller that marks its trace unsampled (`-00`) gets no span. Refer to [MCP tracing](./observability.md#mcp-tracing) for every attribute.

### What is recorded

**Tool arguments and results are recorded by default.** Every `tools/call` span carries the arguments the caller sent and the result your tool returned, each cut to 64 KiB, and a failed call's error text, cut to 500 characters. They can hold personal data or secrets your callers pass to tools. Resource URIs are recorded without a user name, password, query string or fragment, here and in error text.

To record less, set `mcpTracing`:

```typescript
createMcpHandler(() => createServer(), {
  mcpTracing: {
    tracing: { exporter: env.OTLP }, // or an otlpTracing() to share
    storeArguments: false, // leave out gen_ai.tool.call.arguments
    storeResults: (toolName) => toolName !== "get_customer", // per tool
    redact: (toolName, { arguments: args, result, error }) => ({
      arguments: { ...(args as object), apiKey: "[redacted]" },
      result,
      error
    }),
    maxPayloadBytes: 16 * 1024 // default 64 KiB
  }
});
```

- `storeArguments` and `storeResults` take `true`, `false`, or a function of the tool's name.
- Error text counts as part of a result, for every request: a handler can fill it with what it was given, such as a prompt's arguments. It follows `storeResults` and goes through `redact` (asked with the tool's or prompt's name, or the method). With results off, a failed request records only its error class.
- `redact` gets copies of the payloads being recorded and returns what to record instead. If it throws, no payload or error text is recorded.
- `tracing: { exporter, content: false }` (or `toolCalls: false`) also turns payloads off.
- `mcpTracing: false` turns tracing off.
- A request refused for its credentials or scopes never reached a tool: its span records no arguments, result or error text, whatever these options say.

`McpAgent` takes the same object as its `mcpTracing` field, and `createLegacyMcpHandler` as its `mcpTracing` option. The agent's own MCP client follows the same field for its MCP spans. A tool's first `tools/call` is recorded on the agent's `execute_tool` span instead, under the agent's `tracing` settings: refer to [Tracing MCP calls](./mcp-client.md#tracing-mcp-calls). For a per-tool function in a class field, give the field its type, `mcpTracing: McpTracingSetting = { … }`. How an agent's settings combine for its MCP spans:

- Spans go to `mcpTracing.tracing`, else to the agent's `tracing`, else to `env.OTLP`.
- The agent's `tracing` content settings (`content`, `toolCalls`, `errors`) apply wherever the spans go, including when `mcpTracing` names another destination.
- `storeTools` fills in only what those leave unset: it can turn payloads off, never back on.
- Only an explicit `storeArguments` or `storeResults` on `mcpTracing` overrides them. `maxPayloadBytes` and `redact` never turn recording on.
- `mcpTracing = false` records nothing. Think and `AIChatAgent` with `tracing` unset trace natively and record no MCP spans unless `mcpTracing` is set.

```typescript
export class MyMCP extends McpAgent<Env> {
  server = new McpServer({ name: "support", version: "1.0.0" });
  mcpTracing = { storeArguments: false, storeResults: false };

  async init() {
    // register tools
  }
}
```

The types are `McpTracingOptions`, `McpTracingSetting`, `McpPayloads` and `McpPayloadSetting`, from `agents/mcp/server`, `agents/mcp` and `agents/mcp/client`.

### Flushing spans

A span ends when its response is sent, often after the handler has returned a streaming response. Tracing passes each request's spans to `ctx.waitUntil()` so they are exported after that, waiting at most 30 seconds. Call the handler as a Worker would, `handler(request, env, ctx)` or `handler.fetch(request, env, ctx)` (as `OAuthProvider` does), or pass the context to `handler.fetch(request, { ctx })`. Without a context, export is best effort: a span that ends after the response may be lost. Each request sends only its own spans and waits only for those.

### Requests refused before the server

`OAuthProvider` refuses a request without a valid token before `createMcpHandler` sees it. To record those refusals as `auth_failed` spans, wrap the provider with `traceMcpAuth`:

```typescript
import { createMcpHandler, traceMcpAuth } from "agents/mcp/server";

export default traceMcpAuth(
  new OAuthProvider({
    apiRoute: "/mcp",
    // `OAuthProvider` takes an object with `fetch`, and calls it as
    // `fetch(request, env, ctx)`: the context reaches the handler for tracing.
    apiHandler: { fetch: createMcpHandler(createServer).fetch }
    // ...
  })
);
```

`traceMcpAuth` returns the provider's response at once when it isn't a refusal. For a refusal, it first reads a small JSON body (up to 64 KiB, waiting at most 5 seconds) to name the method and the caller's trace, since a Worker can't read the request once it has responded, then sends the span in `ctx.waitUntil()`. A refused request's span keeps the method, the client's name and the caller's trace, and leaves out the resource URI and JSON-RPC ID. An OAuth client's first request normally gets a 401 before it logs in, so a healthy server shows some `auth_failed` spans. A steady stream of them from one client, or from clients that never go on to succeed, is the thing to look into. It records a 401 or 403 on the MCP route (`route`, default `/mcp`) only when the MCP handler never saw the request; requests the handler serves are recorded by the handler, once. Give it the server's `mcpTracing` to send the spans to the same place. The wrapped provider keeps its other handlers. It works the same in front of `McpAgent.serve()`.

### Limits

- A tool or prompt name is recorded only when the server has a handler for it, so clients cannot fill your traces with names of their choosing. JSON-RPC IDs are cut to 128 characters and resource URIs to 1,024.
- Notifications are not recorded. `notifications/cancelled` ends the cancelled request's span with the outcome `cancelled`, as does the client going away while a streamed response is open. A client that disconnects before the response starts can leave no span: tracing does not keep the request alive, so it never keeps your tool running after its caller has gone.
- A task-augmented request's span ends when the task's first response is sent, not when the task completes. `subscriptions/listen` is served before any server instance exists and is not recorded.
- Tracing never fails a request. A span the binding refuses is dropped and reported at most once a minute: through the tracing's `onError` when you pass `tracing`, or on `console.warn` for the default `OTLP` binding. While a binding does not answer, the spans waiting for it are capped at 12 MiB per isolate, across all requests.
- A request refused for its credentials or scopes is named from its body, and joins the caller's trace, only when the body is 64 KiB or smaller and comes with a `Content-Length`. Otherwise its span takes the method from the `Mcp-Method` header and starts a trace of its own.
- A request `createMcpHandler` refuses for its `Host` or `Origin` header is not recorded, by the handler or by `traceMcpAuth`.
- If you also turn on the MCP SDK's own OpenTelemetry instrumentation (`openTelemetry: true` on the server), each request is recorded twice; the Agents SDK warns once when it sees this.

## Authentication

Wrap the handler with `OAuthProvider` from `@cloudflare/workers-oauth-provider` to require OAuth 2.1. The provider serves the authorization, token, and registration endpoints and validates Bearer tokens on `/mcp`:

```typescript
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";

function createServer() {
  const server = new McpServer({ name: "Authenticated", version: "1.0.0" });

  server.registerTool(
    "whoami",
    { description: "Returns the authenticated user" },
    async (context) => {
      const auth = getMcpAuthContext();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              userId: auth?.props.userId,
              clientId: context.http?.authInfo?.clientId,
              scopes: context.http?.authInfo?.scopes
            })
          }
        ]
      };
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export default new OAuthProvider({
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  apiRoute: "/mcp",
  apiHandler: {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      return mcpHandler(request, env, ctx);
    }
  },
  defaultHandler: AuthHandler, // your consent and login flow
  // The URL MCP clients connect to. Every token is bound to it.
  resourceMetadata: { resource: env.MCP_RESOURCE }
});
```

`OAuthProvider` needs an object with a `fetch` method, so wrap the handler as shown. Passing the handler function directly throws at startup.

`getMcpAuthContext().props` returns the `props` you passed to `completeAuthorization()` in your auth flow. Tool callbacks also receive the standard SDK v2 `AuthInfo` at `context.http.authInfo`. `authInfo` is set only when the token has a client ID and `props` is a plain object. Tokens from `resolveExternalToken` have no client ID, so for those only `getMcpAuthContext().props` is available. Do not log or return `context.http.authInfo.token` or `authInfo.extra.props`.

Set `MCP_RESOURCE` with `bindings.text()` in `cloudflare.config.ts` to the URL clients connect to: Workers OAuth Provider 1.x binds every token to it. The OAuth flow also needs a KV namespace bound as `OAUTH_KV`. For a complete server with a login page, see [`examples/mcp-worker-authenticated`](https://github.com/cloudflare/agents/tree/main/examples/mcp-worker-authenticated). For the consent page and signing in through a third-party provider, see [Securing MCP Servers](./securing-mcp-servers.md).

## Elicitation

A tool can ask the user for input by returning `inputRequired(...)`. The client collects the input and retries the request with SDK-managed `requestState` and `inputResponses`. The Worker does not wait while a person responds.

```typescript
import {
  McpServer,
  acceptedContent,
  inputRequired
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer({
    name: "Elicitation Demo",
    version: "1.0.0"
  });
  server.registerTool(
    "ask-name",
    { inputSchema: z.object({}) },
    async (_args, context) => {
      const answer = acceptedContent(
        context.mcpReq.inputResponses,
        "name",
        z.object({ name: z.string() })
      );
      if (!answer) {
        return inputRequired({
          inputRequests: {
            name: inputRequired.elicit({
              message: "What is your name?",
              requestedSchema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"]
              }
            })
          }
        });
      }
      return { content: [{ type: "text", text: `Hello ${answer.name}` }] };
    }
  );
  return server;
}

export default {
  fetch(request, env, ctx) {
    return createMcpHandler(createServer, { legacy: "reject" })(
      request,
      env,
      ctx
    );
  }
} satisfies ExportedHandler;
```

See [`examples/mcp-elicitation-mrtr`](https://github.com/cloudflare/agents/tree/main/examples/mcp-elicitation-mrtr) for a two-round example.

## 2025-era clients

With the default `legacy: "stateless"`, the same endpoint also answers 2025-era Streamable HTTP clients for tools, resources, and prompts. Those clients have no session to receive server-to-client requests, so sampling, pushed elicitation, and roots requests fail immediately. Set `legacy: "reject"` to serve only Stateless clients.

The handler does not serve the standalone SSE transport.

## Lower-level control

If the handler lifecycle does not fit, use the SDK's `WebStandardStreamableHTTPServerTransport` from `@modelcontextprotocol/server` directly in your Worker.

## Upgrading an existing `McpAgent` server

`McpAgent` is deprecated, but existing servers keep working. It is built on MCP SDK v1, which is an optional peer dependency of `agents`, so your package manager no longer installs it for you. Add the exact version your Agents release expects before you upgrade:

```sh
pnpm add agents @modelcontextprotocol/sdk@1.32.3 zod
```

Keep importing `McpServer` from `@modelcontextprotocol/sdk/server/mcp.js` in an `McpAgent`. An SDK v2 server from `@modelcontextprotocol/server` cannot run inside `McpAgent`. The same applies to `WorkerTransport` and `createLegacyMcpHandler` from `agents/mcp`.

`agents/x402` also needs `@modelcontextprotocol/sdk`. It does not load the package at runtime, but its types refer to SDK v1 clients and tools.

If your server imported `@modelcontextprotocol/sdk` without listing it in `package.json`, it only worked because `agents` installed the package. After you upgrade, the build fails with an unresolved `@modelcontextprotocol/sdk` import until you add it.

Client code does not need the v1 SDK. If you import client helpers such as `RPCClientTransport` or `normalizeServerId` from `agents/mcp`, import them from `agents/mcp/client` instead.

To move the server itself to `createMcpHandler`, follow [Migrate to MCP SDK v2](https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/).

## Examples

- [`examples/mcp-worker`](https://github.com/cloudflare/agents/tree/main/examples/mcp-worker): a minimal server with a browser tool tester
- [`examples/mcp-worker-authenticated`](https://github.com/cloudflare/agents/tree/main/examples/mcp-worker-authenticated): OAuth with `OAuthProvider`
- [`examples/mcp-elicitation-mrtr`](https://github.com/cloudflare/agents/tree/main/examples/mcp-elicitation-mrtr): Stateless Elicitation
