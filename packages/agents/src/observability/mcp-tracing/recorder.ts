/**
 * Records the spans `semconv.ts` describes as OTLP spans, and sends them
 * through an `otlp` binding (`env.OTLP`) or anything with its `ingest()`.
 *
 * Each tracer has its own exporters, and a tracer serves one invocation's
 * scope: a request to a stateless handler, a Durable Object, or an MCP
 * client connection in one. A request never sends, or waits on, another
 * request's spans, and a request that ends early holds no other request's
 * send slots. What tracers on one binding share is a cap on the bytes they
 * hold between them, so a binding that stops answering can't take more
 * memory than one exporter would, and a limit of one warning of each kind
 * a minute.
 *
 * MCP spans also have exporters apart from any agent tracing on the same
 * binding, and `tools/call` spans (with `gen_ai.operation.name`) batch apart
 * from the other MCP spans, so a batch the binding refuses takes no spans of
 * another kind with it. Refusals are reported like every export failure:
 * through the tracing's `onError`, or on `console.warn` for the default
 * `OTLP` binding.
 */
import * as cloudflareWorkers from "cloudflare:workers";
import { anchored } from "../otlp/anchor";
import {
  ambientSpan,
  relateToAmbient,
  withAmbientSpan,
  type AmbientSpan
} from "../otlp/ambient";
import { fitPayloads, spanBytes } from "../otlp/content";
import {
  Exporter,
  MAX_HELD_BYTES,
  SpanKind,
  newSpanId,
  newTraceId,
  warnToConsole,
  type OTLPSink,
  type OTLPSpanLink,
  type OTLPTraceRequest,
  type SpanRecord,
  type TracingWarning
} from "../otlp/otlp";
import { records, type TracingContent } from "../otlp/recording";
import {
  recordingOf,
  resolveTracing,
  sinkOf,
  type TracingConfig
} from "../otlp/tracing";
import { nativeTracing } from "../tracing/cloudflare";
import { registerInvocationFlush } from "../tracing/tracer";
import { cappedJson, copyOf } from "./payload";
import {
  describeResponse,
  McpAttributes,
  scrubText,
  type McpRequestSpan,
  type McpResponse,
  type McpTraceContext
} from "./semconv";

/** Whether to record a payload: for every tool, or decided per tool name. */
export type McpPayloadSetting = boolean | ((toolName: string) => boolean);

/**
 * A `tools/call` call's payloads, as `redact` sees and returns them: the
 * arguments, the result, and the error text when the call failed, which
 * counts as part of the result.
 */
export type McpPayloads = {
  readonly arguments?: unknown;
  readonly result?: unknown;
  readonly error?: string;
};

/**
 * How an MCP server, or an agent's MCP client, records spans. Tool
 * arguments and results are recorded unless these say otherwise.
 */
export type McpTracingOptions = {
  /**
   * Where MCP spans go: the options for an OTLP tracing
   * (`{ exporter: env.OTLP }`), or an `otlpTracing()` to share with an
   * agent. Default: `env.OTLP`, when the Worker has an `otlp` binding named
   * `OTLP`.
   */
  readonly tracing?: TracingConfig;
  /**
   * Record `tools/call` arguments as `gen_ai.tool.call.arguments`: `true`,
   * `false`, or a function of the tool's name. Default: true, unless the
   * tracing records no tool calls (`toolCalls` or `content` set to false).
   */
  readonly storeArguments?: McpPayloadSetting;
  /**
   * Record `tools/call` results as `gen_ai.tool.call.result`, and the error
   * text of any failed request as its span status message: `true`, `false`,
   * or a function of the tool's name (for other requests, the prompt's name
   * or the method). Off, a failed request records only its error class.
   * Default: as `storeArguments`.
   */
  readonly storeResults?: McpPayloadSetting;
  /**
   * Rewrites a call's payloads before they are recorded, for example to
   * remove secrets. It gets copies of the payloads being recorded, and what
   * it returns is recorded in their place. If it throws, no payload or error
   * text is recorded.
   */
  readonly redact?: (toolName: string, payloads: McpPayloads) => McpPayloads;
  /**
   * UTF-8 bytes each payload may take as JSON. A longer one is cut and ends
   * with a `…[truncated: N bytes]` marker. Default: 64 KiB.
   */
  readonly maxPayloadBytes?: number;
};

/**
 * MCP tracing: options, `true` for the defaults, or `false` for none. Unset
 * means the defaults.
 */
export type McpTracingSetting = McpTracingOptions | boolean;

/**
 * @internal What an agent's own `tracing` and `storeTools` say about MCP
 * payloads, carried on the setting an agent resolves (`agentMcpTracing`).
 * It holds wherever the spans go; only an explicit `storeArguments` or
 * `storeResults` overrides it.
 */
export const AGENT_RECORDING: unique symbol = Symbol("agentRecording");

/** @internal */
export type AgentRecording = {
  /** The agent's tracing's content settings. */
  readonly recording?: TracingContent;
  /** The agent's `storeTools`, which fills in only what those leave unset. */
  readonly storeTools?: boolean;
};

/** @internal A setting with the agent's recording attached. */
export type AgentMcpTracingOptions = McpTracingOptions & {
  readonly [AGENT_RECORDING]?: AgentRecording;
};

/** The default cap on each recorded payload. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

/** How long an invocation waits for its spans to be sent before giving up. */
export const FLUSH_TIMEOUT_MS = 30_000;

const SCOPE = { name: "agents/mcp", version: "1" } as const;

/** One warning of each kind a minute: refusals repeat on every request. */
const WARNING_INTERVAL_MS = 60_000;

/**
 * How long bytes stay counted when their batch never reports back: past the
 * exporter's 30 s send timeout, a send cancelled with the request that made
 * it, or a span the exporter dropped without sending.
 */
const HOLD_EXPIRY_MS = 35_000;

/** Bytes of one ended span, counted against its binding until sent. */
type Held = { readonly bytes: number; readonly at: number };

/** What every tracer on one binding shares. */
class Binding {
  /** Bytes of ended spans not yet answered for, across all tracers. */
  held = 0;
  readonly lastReported = new Map<string, number>();
  readonly #entries = new Set<Held>();
  #prunedAt = 0;

  constructor(readonly sink: OTLPSink) {}

  /** Counts `bytes`, unless that would pass the cap. */
  hold(bytes: number): Held | undefined {
    this.#prune();
    if (this.held + bytes > MAX_HELD_BYTES) {
      return undefined;
    }

    const entry = { bytes, at: Date.now() };
    this.#entries.add(entry);
    this.held += bytes;
    return entry;
  }

  release(entry: Held): void {
    if (this.#entries.delete(entry)) {
      this.held -= entry.bytes;
    }
  }

  /** Releases entries whose batch never reported back, at most once a second. */
  #prune(): void {
    const now = Date.now();
    if (now - this.#prunedAt < 1000) return;

    this.#prunedAt = now;
    for (const entry of this.#entries) {
      if (now - entry.at > HOLD_EXPIRY_MS) {
        this.release(entry);
      }
    }
  }
}

const bindings = new WeakMap<OTLPSink, Binding>();

function bindingOf(sink: OTLPSink): Binding {
  let binding = bindings.get(sink);
  if (binding === undefined) {
    binding = new Binding(sink);
    bindings.set(sink, binding);
  }
  return binding;
}

/** `report`, at most once a minute for each kind of warning on `binding`. */
function limitedWarn(
  binding: Binding,
  report: (warning: TracingWarning) => void
): (warning: TracingWarning) => void {
  return (warning) => {
    const key = `${warning.name}:${warning.fields.operation}:${warning.fields.status}:${warning.fields.error_type}`;
    const now = Date.now();
    const last = binding.lastReported.get(key);
    if (last !== undefined && now - last < WARNING_INTERVAL_MS) return;

    binding.lastReported.set(key, now);
    try {
      report(warning);
    } catch {
      // The host's logger threw: nothing is left to tell.
    }
  };
}

/** The `otlp` binding in `env`, if the Worker has one named `OTLP`. */
export function otlpBindingOf(env: unknown): OTLPSink | undefined {
  if (typeof env !== "object" || env === null) {
    return undefined;
  }

  const binding = (env as { OTLP?: unknown }).OTLP;
  const ingest = (binding as { ingest?: unknown } | null | undefined)?.ingest;
  return typeof ingest === "function" ? (binding as OTLPSink) : undefined;
}

/** The Worker's bindings, where the runtime exposes them to modules. */
export function workerEnv(): unknown {
  return (cloudflareWorkers as { env?: unknown }).env;
}

/** Records the MCP spans of one invocation's scope. */
export type McpTracer = {
  /** Where the spans go, compared by identity to decide parents. */
  readonly sink: object;
  /**
   * Starts the span for a request `semconv.describeRequest()` described.
   * A request whose caller didn't sample it records nothing.
   */
  start(request: McpRequestSpan, options?: McpSpanOptions): McpSpan;
  /** Sends this tracer's ended spans; settles within `FLUSH_TIMEOUT_MS`. */
  flush(): Promise<void>;
  /** Reports a tracing failure; never throws. */
  report(operation: string, error: unknown): void;
};

export type McpSpanOptions = {
  /** Other contexts to link, such as the HTTP request's `traceparent`. */
  readonly links?: readonly McpTraceContext[];
  /** Keeps the invocation alive until the span is exported. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Start time, epoch ms. Default: now. */
  readonly startTime?: number;
};

/** One MCP span, recording or not. Tracing failures never reach the request. */
export type McpSpan = {
  readonly traceId: string;
  readonly spanId: string;
  /** False when the caller didn't sample the trace: nothing is recorded. */
  readonly recording: boolean;
  /** The context to send as the request's `traceparent`. */
  readonly traceContext: McpTraceContext;
  /** Runs `fn` under this span. */
  run<T>(fn: () => T): T;
  /** Ends the span with `response`. Later calls do nothing. */
  end(response: McpResponse): void;
};

/**
 * A new tracer for one invocation's scope, or `undefined` when MCP tracing
 * is off: `false`, or no tracing given and no `OTLP` binding in `env`.
 */
export function resolveMcpTracer(
  setting: McpTracingSetting | undefined,
  env: unknown
): McpTracer | undefined {
  if (setting === false) {
    return undefined;
  }

  const options = setting === true ? undefined : setting;
  const config = options?.tracing;
  if (config === undefined) {
    const sink = otlpBindingOf(env);
    if (sink === undefined) {
      return undefined;
    }

    const binding = bindingOf(sink);
    return new Tracer(
      binding,
      limitedWarn(binding, warnToConsole),
      {},
      options
    );
  }

  const tracing = resolveTracing(config);
  const { sink, warn } = sinkOf(tracing);
  const binding = bindingOf(sink);
  return new Tracer(
    binding,
    limitedWarn(binding, warn),
    recordingOf(tracing),
    options
  );
}

type RecordingPolicy = {
  readonly arguments: (toolName: string) => boolean;
  readonly results: (toolName: string) => boolean;
  readonly errors: () => boolean;
  readonly redact: McpTracingOptions["redact"];
  readonly maxPayloadBytes: number;
};

/** The tracer of one scope: its exporters, and the bytes it holds. */
class Tracer implements McpTracer {
  readonly sink: object;
  readonly #binding: Binding;
  readonly #warn: (warning: TracingWarning) => void;
  readonly #policy: RecordingPolicy;
  #exporters: { genAI: Exporter; protocol: Exporter } | undefined;
  /** This tracer's ended spans, by span ID, until their batch is answered. */
  readonly #held = new Map<string, Held>();

  constructor(
    binding: Binding,
    warn: (warning: TracingWarning) => void,
    recording: TracingContent,
    options: AgentMcpTracingOptions | undefined
  ) {
    this.sink = binding.sink;
    this.#binding = binding;
    this.#warn = warn;

    // Payloads are recorded only when every say-so allows them: the
    // destination tracing's content settings, and the agent's own (its
    // tracing's `content` or `toolCalls`, then `storeTools` for what those
    // leave unset). An explicit `storeArguments` or `storeResults` decides on
    // its own. `maxPayloadBytes` and `redact` never turn recording on.
    const agent = options?.[AGENT_RECORDING];
    const allowed = (key: "toolCalls" | "errors") =>
      records(recording, key) &&
      records(
        agent?.recording ?? {},
        key,
        key === "toolCalls" ? (agent?.storeTools ?? true) : true
      );

    const setting = (
      value: McpPayloadSetting | undefined,
      toolName: string
    ) => {
      if (value === undefined) {
        return allowed("toolCalls");
      }

      if (typeof value !== "function") {
        return value;
      }

      try {
        return value(toolName) === true;
      } catch (error) {
        this.report("payload_setting", error);
        return false;
      }
    };

    this.#policy = {
      arguments: (toolName) => setting(options?.storeArguments, toolName),
      results: (toolName) => setting(options?.storeResults, toolName),
      errors: () => allowed("errors"),
      redact: options?.redact,
      maxPayloadBytes: options?.maxPayloadBytes ?? MAX_PAYLOAD_BYTES
    };
  }

  readonly report = (operation: string, error: unknown): void => {
    this.#warn({
      name: "tracing_failed",
      fields: {
        operation,
        error_type: error instanceof Error ? error.name : typeof error
      }
    });
  };

  start(request: McpRequestSpan, options?: McpSpanOptions): McpSpan {
    const unsampled = unsampledContext(request);
    if (unsampled !== undefined) {
      return new NonRecordingSpan(unsampled, this.sink);
    }

    return new RecordingSpan(this, this.#policy, request, options);
  }

  /** Where a span with these attributes is exported. */
  exporterFor(genAI: boolean): Exporter {
    this.#exporters ??= {
      genAI: this.#exporter(),
      protocol: this.#exporter()
    };
    return genAI ? this.#exporters.genAI : this.#exporters.protocol;
  }

  #exporter(): Exporter {
    return new Exporter({
      sink: { ingest: (payload) => this.#ingest(payload) },
      warn: this.#warn,
      serviceName: "agents",
      scope: SCOPE
    });
  }

  /** Sends a batch, and releases its bytes once the binding answers. */
  #ingest(payload: OTLPTraceRequest): Promise<Response> {
    const entries: Held[] = [];
    for (const resource of payload.resourceSpans) {
      for (const scope of resource.scopeSpans) {
        for (const span of scope.spans) {
          const entry = this.#held.get(span.spanId);
          if (entry !== undefined) {
            this.#held.delete(span.spanId);
            entries.push(entry);
          }
        }
      }
    }
    const release = () => {
      for (const entry of entries) {
        this.#binding.release(entry);
      }
    };

    let answer: Promise<Response>;
    try {
      answer = Promise.resolve(this.#binding.sink.ingest(payload));
    } catch (error) {
      release();
      return Promise.reject(error);
    }

    return answer.finally(release);
  }

  /**
   * Ends `record` and queues it, unless the binding's tracers already hold
   * as much as one exporter may: then it is dropped and reported.
   */
  queue(record: SpanRecord): boolean {
    const entry = this.#binding.hold(spanBytes(record.name, record.attributes));
    if (entry === undefined) {
      this.#warn({
        name: "spans_dropped",
        fields: {
          dropped: 1,
          trace_ids: record.traceId,
          held_bytes: this.#binding.held
        }
      });
      return false;
    }

    this.#held.set(record.spanId, entry);
    record.end();
    return true;
  }

  /** Waits, at most `FLUSH_TIMEOUT_MS`, for this tracer's spans to be sent. */
  readonly flush = async (): Promise<void> => {
    const exporters = this.#exporters;
    if (exporters === undefined) return;

    try {
      await withTimeout(
        Promise.all([exporters.genAI.flush(), exporters.protocol.flush()]),
        FLUSH_TIMEOUT_MS
      );
    } catch (error) {
      this.report("flush", error);
    }
  };
}

/** Error text longer than this is cut before it's scrubbed or recorded. */
const MAX_ERROR_TEXT = 4096;

/**
 * `text` cut to `MAX_ERROR_TEXT`, without the token the cut went through:
 * a URI cut before its `@` would look like a host.
 */
function boundedText(text: string | undefined): string | undefined {
  if (text === undefined || text.length <= MAX_ERROR_TEXT) {
    return text;
  }

  const cut = text.slice(0, MAX_ERROR_TEXT);
  const lastSpace = cut.search(/\s\S*$/);
  return lastSpace === -1 ? undefined : cut.slice(0, lastSpace);
}

/** `promise`, or nothing once `ms` have passed. */
async function withTimeout(
  promise: Promise<unknown>,
  ms: number
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The context of a request its caller didn't sample: its own `traceparent`,
 * or, without one, an unsampled ambient context it runs under.
 */
function unsampledContext(
  request: McpRequestSpan
): McpTraceContext | undefined {
  if (request.parent !== undefined) {
    return request.parent.sampled ? undefined : request.parent;
  }

  const ambient = ambientSpan();
  if (ambient?.sampled !== false) {
    return undefined;
  }

  return { traceId: ambient.traceId, spanId: ambient.spanId, sampled: false };
}

/**
 * A span for a request its caller didn't sample: records nothing, and keeps
 * the caller's unsampled context for work under it, so MCP calls a handler
 * makes send `-00` too.
 */
class NonRecordingSpan implements McpSpan {
  readonly recording = false;
  readonly traceId: string;
  readonly spanId: string;

  constructor(
    readonly traceContext: McpTraceContext,
    private readonly sink: object
  ) {
    this.traceId = traceContext.traceId;
    this.spanId = traceContext.spanId;
  }

  run<T>(fn: () => T): T {
    return withAmbientSpan(
      {
        traceId: this.traceId,
        spanId: this.spanId,
        source: "mcp",
        sink: this.sink,
        sampled: false
      },
      fn
    );
  }

  end(): void {}
}

/**
 * A recorded MCP span. A server span runs its handler under it (`run`),
 * with a Workers tracing anchor when the runtime links spans; a client span
 * puts its context into the request's `_meta` (`traceContext`).
 */
class RecordingSpan implements McpSpan {
  readonly recording = true;
  readonly traceId: string;
  readonly spanId: string;
  readonly #record: SpanRecord | undefined;
  readonly #tracer: Tracer;
  readonly #policy: RecordingPolicy;
  readonly #request: McpRequestSpan;
  readonly #waitUntil: McpSpanOptions["waitUntil"];
  readonly #parented: boolean;
  /** The arguments as they arrived: JSON, or a copy for `redact`. */
  readonly #arguments: { json?: string; copy?: unknown } | undefined;
  #ended = false;
  #settle: (() => void) | undefined;
  readonly #settled: Promise<void>;

  constructor(
    tracer: Tracer,
    policy: RecordingPolicy,
    request: McpRequestSpan,
    options: McpSpanOptions = {}
  ) {
    this.#tracer = tracer;
    this.#policy = policy;
    this.#request = request;
    this.#waitUntil = options.waitUntil;
    this.#settled = new Promise((resolve) => {
      this.#settle = resolve;
    });

    // The caller's context from `_meta` parents the span. The span the work
    // already runs under is the parent without one, when it goes to the
    // same sink; otherwise it is linked.
    const ambient = relateToAmbient(tracer.sink);
    const parent = request.parent ?? ambient.parent;
    const ambientLink =
      request.parent !== undefined
        ? (ambient.parent ?? ambient.link)
        : ambient.link;
    const links = linksOf(parent, [
      ...(ambientLink !== undefined ? [ambientLink] : []),
      ...(options.links ?? [])
    ]);

    this.traceId = parent?.traceId ?? newTraceId();
    this.spanId = newSpanId();
    this.#parented = parent !== undefined;
    this.#arguments = this.#snapshotArguments();

    try {
      this.#record = tracer
        .exporterFor(
          request.attributes[McpAttributes.GenAIOperationName] !== undefined
        )
        .start({
          name: request.name,
          kind: request.kind === "server" ? SpanKind.SERVER : SpanKind.CLIENT,
          traceId: this.traceId,
          spanId: this.spanId,
          parentSpanId: parent?.spanId,
          startTime: options.startTime,
          attributes: request.attributes,
          links
        });
    } catch (error) {
      tracer.report("start", error);
    }
  }

  /**
   * The arguments as the caller sent them, before a handler can change
   * them: JSON within the cap, or, for `redact`, a copy. Nothing when they
   * aren't recorded.
   */
  #snapshotArguments(): { json?: string; copy?: unknown } | undefined {
    const request = this.#request;
    if (
      request.method !== "tools/call" ||
      request.toolArguments === undefined
    ) {
      return undefined;
    }

    try {
      if (!this.#policy.arguments(request.target?.name ?? "")) {
        return undefined;
      }

      if (this.#policy.redact !== undefined) {
        return { copy: copyOf(request.toolArguments) };
      }

      return {
        json: cappedJson(request.toolArguments, this.#policy.maxPayloadBytes)
      };
    } catch (error) {
      this.#tracer.report("arguments", error);
      return undefined;
    }
  }

  get traceContext(): McpTraceContext {
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      sampled: true,
      ...(this.#request.parent?.tracestate !== undefined && {
        tracestate: this.#request.parent.tracestate
      })
    };
  }

  /**
   * Runs `fn` under this span: OTLP spans it opens nest under it, and, when
   * Workers tracing links spans, so does what the runtime records.
   */
  run<T>(fn: () => T): T {
    const ambient: AmbientSpan = {
      traceId: this.traceId,
      spanId: this.spanId,
      source: "mcp",
      sink: this.#tracer.sink
    };
    const body = () => withAmbientSpan(ambient, fn);

    // A server span anchors its handler; a client span only when it's a root,
    // since a parented one already runs under its parent's anchor.
    if (this.#request.kind === "client" && this.#parented) {
      return body();
    }

    let outcome:
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly error: unknown }
      | undefined;

    const anchoredBody = () => {
      try {
        outcome = { ok: true, value: body() };
      } catch (error) {
        outcome = { ok: false, error };
      }
      return this.#settled;
    };

    try {
      void anchored({
        runtime: nativeTracing,
        agentSpan: {
          name: this.#request.name,
          traceId: this.traceId,
          spanId: this.spanId
        },
        onError: (error) => this.#tracer.report("anchor", error),
        body: anchoredBody
      }).catch(() => {});
    } catch (error) {
      this.#tracer.report("anchor", error);
    }

    // `anchored` runs the body synchronously, once, unless it failed first.
    if (outcome === undefined) {
      return body();
    }

    if (!outcome.ok) {
      throw outcome.error;
    }

    return outcome.value;
  }

  end(response: McpResponse): void {
    if (this.#ended) return;
    this.#ended = true;

    try {
      this.#finish(response);
    } catch (error) {
      this.#tracer.report("finish", error);
    } finally {
      this.#settle?.();
    }
  }

  #finish(response: McpResponse): void {
    const record = this.#record;
    if (record === undefined) return;

    const end = describeResponse(this.#request, response);
    record.name = end.name;
    record.set(end.attributes);

    // A refused request never reached a handler: no payloads, no text.
    // Error text is looked at only when it would be recorded, and cut
    // before anything scans it.
    let message = this.#policy.errors()
      ? boundedText(end.error?.message)
      : undefined;
    if (response.type === "auth_failed") {
      message = undefined;
    } else if (this.#request.method === "tools/call") {
      message = this.#recordPayloads(record, end.toolResult, message);
    } else if (message !== undefined) {
      message = this.#errorText(message);
    }

    if (message !== undefined) {
      message = scrubText(message);
    }

    if (end.error !== undefined) {
      record.fail(end.error.type, message);
    }

    if (this.#tracer.queue(record)) {
      this.#flush();
    }
  }

  /**
   * The error text of a request other than `tools/call`, which a handler
   * can fill with what it was given (a prompt's arguments, a resource's
   * name): like a tool's, it follows `storeResults` and goes through
   * `redact`, both asked with the prompt's name or the method.
   */
  #errorText(message: string): string | undefined {
    const name = this.#request.target?.name ?? this.#request.method;
    if (!this.#policy.results(name)) {
      return undefined;
    }

    const redact = this.#policy.redact;
    if (redact === undefined) {
      return message;
    }

    try {
      const redacted = redact(name, { error: message });
      return typeof redacted.error === "string" ? redacted.error : undefined;
    } catch (failure) {
      this.#tracer.report("redact", failure);
      return undefined;
    }
  }

  /**
   * Records a call's arguments and result, and returns the error text to
   * record: a tool's error text is part of its result, so it follows
   * `storeResults` and goes through `redact`.
   */
  #recordPayloads(
    record: SpanRecord,
    toolResult: unknown,
    errorText: string | undefined
  ): string | undefined {
    const toolName = this.#request.target?.name ?? "";
    const storeResult = this.#policy.results(toolName);
    const cap = this.#policy.maxPayloadBytes;

    let argumentsJson = this.#arguments?.json;
    let resultJson: string | undefined;
    let error = storeResult ? errorText : undefined;

    const redact = this.#policy.redact;
    if (redact === undefined) {
      resultJson = storeResult ? cappedJson(toolResult, cap) : undefined;
    } else {
      const given: McpPayloads = {
        ...(this.#arguments !== undefined && {
          arguments: this.#arguments.copy
        }),
        ...(storeResult &&
          toolResult !== undefined && {
            result: copyOf(toolResult)
          }),
        ...(error !== undefined && { error })
      };
      if (Object.keys(given).length > 0) {
        try {
          const redacted = redact(toolName, given);
          argumentsJson =
            this.#arguments !== undefined
              ? cappedJson(redacted.arguments, cap)
              : undefined;
          resultJson = storeResult
            ? cappedJson(redacted.result, cap)
            : undefined;
          error =
            storeResult && typeof redacted.error === "string"
              ? redacted.error
              : undefined;
        } catch (failure) {
          // Fail closed: a redactor that throws records nothing.
          this.#tracer.report("redact", failure);
          return undefined;
        }
      }
    }

    if (argumentsJson !== undefined || resultJson !== undefined) {
      record.set(
        fitPayloads(record.name, record.attributes, {
          argumentsJson,
          result: resultJson
        })
      );
    }

    return error;
  }

  /** Keeps the invocation alive until this tracer's spans are sent. */
  #flush(): void {
    const flush = this.#tracer.flush;
    registerInvocationFlush(flush);

    if (this.#waitUntil === undefined) return;

    try {
      this.#waitUntil(flush());
    } catch (error) {
      this.#tracer.report("flush", error);
    }
  }
}

/** Links to `contexts`, except the parent and duplicates. */
function linksOf(
  parent: { readonly spanId: string } | undefined,
  contexts: readonly {
    readonly traceId: string;
    readonly spanId: string;
    readonly tracestate?: string;
  }[]
): OTLPSpanLink[] {
  const seen = new Set(parent === undefined ? [] : [parent.spanId]);
  const links: OTLPSpanLink[] = [];

  for (const context of contexts) {
    if (seen.has(context.spanId)) continue;

    seen.add(context.spanId);
    links.push({
      traceId: context.traceId,
      spanId: context.spanId,
      ...(context.tracestate !== undefined && {
        traceState: context.tracestate
      })
    });
  }

  return links;
}
