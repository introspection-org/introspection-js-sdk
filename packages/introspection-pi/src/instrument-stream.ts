/**
 * Wrap a pi-agent `StreamFn` so each invocation emits a `chat` span that
 * conforms to the OTEL GenAI semantic convention.
 */

import {
  context as otelContext,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context as OtelContext,
  type Meter,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  GenAi,
  GenAiSpanName,
  IntrospectionAttr,
  type AbortTerminationReason,
} from "@introspection-sdk/types";
import {
  chatRequestAttributes,
  chatResponseAttributes,
  serverAttributes,
  type AgentMeta,
} from "./attributes.js";
import type { ContextEditTelemetry } from "./context-edits.js";
import { classifyErrorType, classifyThrownErrorType } from "./error-type.js";
import { genAiMetrics, type GenAiMetrics } from "./metrics.js";

/**
 * The context argument of the installed Pi's {@link StreamFn}: `Context` on
 * Pi < 0.86, `TranscriptContext` (prompt and tools as system messages) after.
 */
export type StreamContext = Parameters<StreamFn>[1];

export interface InstrumentStreamOptions {
  /** Tracer to start the chat span on. */
  tracer: Tracer;
  /** Required metadata stamped onto every chat span. */
  meta: AgentMeta;
  /**
   * Optional meter. When set, the wrapper also records the GenAI client
   * metrics (`gen_ai.client.token.usage`, `gen_ai.client.operation.duration`,
   * `gen_ai.client.operation.time_to_first_chunk`,
   * `gen_ai.client.operation.time_per_output_chunk`).
   */
  meter?: Meter;
  /**
   * Returns the parent OTel context for the next chat span. If undefined or
   * returns null, `context.active()` is used at call time.
   */
  getParentContext?: () => OtelContext | null | undefined;
  /**
   * Caller-specific attributes (e.g. tenant labels, correlation IDs) layered
   * on top of the GenAI semconv attributes for each chat span.
   */
  extraAttributes?: (model: Model<Api>, context: StreamContext) => Attributes;
  /** Override the default span name builder (default: `chat {model.id}`). */
  spanName?: (model: Model<Api>, context: StreamContext) => string;
  /**
   * Returns the compaction summaries known for the session, read at span
   * time so summaries created mid-session are picked up. Source them
   * structurally from pi's session tree —
   * `session.sessionManager.getEntries()` filtered to
   * `type === "compaction"`, mapped to `summary` — so detection does not
   * depend on the prose wrapper pi renders around the summary.
   * (`instrumentSession` wires exactly this; prefer it when you hold a
   * session rather than a bare stream function.)
   */
  getCompactionSummaries?: () => readonly string[];
  /**
   * Returns the `introspection.context_edit.*` attributes and events for the
   * next chat span. Called exactly once per span, so a stateful reader can
   * report the edits appended since the previous one. `instrumentSession`
   * wires one that reads Pi's `context_edit` session entries.
   */
  getContextEdits?: () => ContextEditTelemetry;
  /**
   * Classify a stream that ended with stop reason `"aborted"` (the caller's
   * AbortSignal fired mid-generation; pi never maps provider timeouts to
   * `"aborted"`). Called at span end. Return the
   * `introspection.termination_reason` to stamp on the span —
   * `"cancelled"` (user/runtime stop) or `"awaiting_user"` (paused for an
   * interrupt) — and the span ends with status Unset and no exception:
   * a requested cancellation is an outcome, not a failure. Return `null`
   * to keep the abort classified as an error (the host did not request
   * this cancellation). When omitted, aborts default to `"cancelled"`.
   */
  abortTerminationReason?: () => AbortTerminationReason | null;
}

/**
 * Wrap a {@link StreamFn} to emit `chat {model}` spans (CLIENT kind — the
 * model runs in a remote process).
 *
 * Reassign `agent.streamFunction` with the result:
 *
 * ```ts
 * agent.streamFunction = instrumentStream(agent.streamFunction, { tracer, meta });
 * ```
 *
 * The wrapper preserves the {@link StreamFn} contract: errors thrown by the
 * underlying `streamFn` are surfaced through the returned event stream as
 * `error` events, never thrown synchronously.
 */
export function instrumentStream(
  streamFn: StreamFn,
  opts: InstrumentStreamOptions,
): StreamFn {
  const buildSpanName =
    opts.spanName ?? ((model) => GenAiSpanName.chat(model.id));
  const metrics = opts.meter ? genAiMetrics(opts.meter) : undefined;

  return ((model, context, options) => {
    const parentContext = opts.getParentContext?.() ?? otelContext.active();

    // Compute the full attribute set up front and pass it at span creation
    // time so samplers see gen_ai.operation.name / provider / model /
    // server.*.
    const contextEdits = opts.getContextEdits?.();
    const attributes: Attributes = {
      ...chatRequestAttributes(model, context, opts.meta, {
        compactionSummaries: opts.getCompactionSummaries?.(),
        streamOptions: options,
      }),
      ...contextEdits?.attributes,
      ...opts.extraAttributes?.(model, context),
    };

    const span = opts.tracer.startSpan(
      buildSpanName(model, context),
      { kind: SpanKind.CLIENT, attributes },
      parentContext ?? undefined,
    );
    for (const event of contextEdits?.events ?? []) {
      span.addEvent(event.name, event.attributes, event.time);
    }

    const proxy = createAssistantMessageEventStream();
    const spanContext = trace.setSpan(
      parentContext ?? otelContext.active(),
      span,
    );

    void runUpstream({
      streamFn,
      model,
      context,
      options,
      spanContext,
      span,
      proxy,
      metrics,
      abortTerminationReason: opts.abortTerminationReason,
    });

    return proxy;
  }) as StreamFn;
}

interface RunUpstreamArgs {
  streamFn: StreamFn;
  model: Model<Api>;
  context: StreamContext;
  options: Parameters<StreamFn>[2];
  spanContext: OtelContext;
  span: Span;
  proxy: AssistantMessageEventStream;
  metrics?: GenAiMetrics;
  abortTerminationReason?: () => AbortTerminationReason | null;
}

async function runUpstream({
  streamFn,
  model,
  context,
  options,
  spanContext,
  span,
  proxy,
  metrics,
  abortTerminationReason,
}: RunUpstreamArgs): Promise<void> {
  let finished = false;
  const startedAt = Date.now();
  const startedAtMonotonic = performance.now();
  let lastChunkAt: number | undefined;

  try {
    const upstream = await otelContext.with(spanContext, () =>
      streamFn(model, context, options),
    );

    for await (const event of upstream) {
      if (isOutputChunk(event)) {
        const now = performance.now();
        if (lastChunkAt === undefined) {
          const timeToFirstChunk = (now - startedAtMonotonic) / 1000;
          span.setAttribute(
            "gen_ai.response.time_to_first_chunk",
            timeToFirstChunk,
          );
          metrics?.timeToFirstChunk.record(
            timeToFirstChunk,
            chatMetricAttributes(model),
          );
        } else {
          metrics?.timePerOutputChunk.record(
            (now - lastChunkAt) / 1000,
            chatMetricAttributes(model),
          );
        }
        lastChunkAt = now;
      }
      proxy.push(event);
      if (!finished && (event.type === "done" || event.type === "error")) {
        finished = true;
        finishSpan({
          span,
          event,
          model,
          startedAt,
          metrics,
          abortTerminationReason,
        });
      }
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const errorEvent: Extract<AssistantMessageEvent, { type: "error" }> = {
      type: "error",
      reason: options?.signal?.aborted === true ? "aborted" : "error",
      error: assistantErrorMessage(
        model,
        errorMessage,
        options?.signal?.aborted === true,
      ),
    };
    proxy.push(errorEvent);
    if (!finished) {
      finished = true;
      finishSpan({
        span,
        event: errorEvent,
        model,
        startedAt,
        metrics,
        abortTerminationReason,
        exception: options?.signal?.aborted === true ? undefined : err,
        errorTypeOverride:
          options?.signal?.aborted === true
            ? undefined
            : classifyThrownErrorType(err),
      });
    }
  } finally {
    if (!finished) {
      // Upstream iterated to completion without a `done` or `error` event.
      // That is a protocol violation, and it is not survivable by staying
      // quiet: `EventStream` only settles on a terminal event, so the
      // consumer's `for await` and `result()` would both park forever on a
      // call that has already returned. Synthesize the error, which ends the
      // stream, settles `result()`, and closes the span.
      finished = true;
      const errorEvent: Extract<AssistantMessageEvent, { type: "error" }> = {
        type: "error",
        reason: "error",
        error: assistantErrorMessage(
          model,
          "Upstream stream ended without a terminal event",
          false,
        ),
      };
      proxy.push(errorEvent);
      finishSpan({
        span,
        event: errorEvent,
        model,
        startedAt,
        metrics,
        abortTerminationReason,
      });
    }
  }
}

function isOutputChunk(event: AssistantMessageEvent): boolean {
  return (
    (event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "toolcall_delta") &&
    event.delta.length > 0
  );
}

interface FinishSpanArgs {
  span: Span;
  event: Extract<AssistantMessageEvent, { type: "done" | "error" }>;
  model: Model<Api>;
  startedAt: number;
  metrics?: GenAiMetrics;
  abortTerminationReason?: () => AbortTerminationReason | null;
  exception?: unknown;
  errorTypeOverride?: string;
}

function finishSpan({
  span,
  event,
  model,
  startedAt,
  metrics,
  abortTerminationReason,
  exception,
  errorTypeOverride,
}: FinishSpanArgs): void {
  const message = event.type === "done" ? event.message : event.error;
  span.setAttributes(chatResponseAttributes(message));

  const aborted =
    (event.type === "error" && event.reason === "aborted") ||
    message.stopReason === "aborted";
  const terminationReason = !aborted
    ? null
    : abortTerminationReason
      ? abortTerminationReason()
      : "cancelled";

  let errorType: string | undefined;
  if (terminationReason !== null) {
    // A requested cancellation is an outcome, not a failure: status stays
    // Unset (no success assertion over a truncated generation, no error),
    // no synthetic exception. finish_reasons=["aborted"] is already on the
    // span via chatResponseAttributes.
    span.setAttribute(IntrospectionAttr.TERMINATION_REASON, terminationReason);
  } else if (
    aborted ||
    event.type === "error" ||
    message.stopReason === "error"
  ) {
    // An aborted stream lands here only when the host did not claim the
    // abort (callback returned null) — fail toward a false error, never a
    // hidden one.
    const errorMessage = message.errorMessage ?? "Unknown error";
    errorType =
      errorTypeOverride ?? classifyErrorType(errorMessage, "model_error");
    recordSpanException(span, exception ?? new Error(errorMessage), errorType);
    span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage });
  }

  if (metrics) {
    recordCompletionMetrics(metrics, model, message, startedAt, errorType);
  }

  span.end();
}

function chatMetricAttributes(model: Model<Api>): Attributes {
  return {
    [GenAi.OPERATION_NAME]: "chat",
    [GenAi.PROVIDER_NAME]: model.provider,
    [GenAi.REQUEST_MODEL]: model.id,
    ...serverAttributes(model.baseUrl),
  };
}

function recordCompletionMetrics(
  metrics: GenAiMetrics,
  model: Model<Api>,
  message: AssistantMessage,
  startedAt: number,
  errorType: string | undefined,
): void {
  const attributes = chatMetricAttributes(model);
  const responseModel = message.responseModel ?? message.model;
  if (responseModel) {
    attributes[GenAi.RESPONSE_MODEL] = responseModel;
  }

  const durationAttributes = errorType
    ? { ...attributes, "error.type": errorType }
    : attributes;
  metrics.operationDuration.record(
    (Date.now() - startedAt) / 1000,
    durationAttributes,
  );

  const inputTokens =
    message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
  if (inputTokens > 0) {
    metrics.tokenUsage.record(inputTokens, {
      ...attributes,
      "gen_ai.token.type": "input",
    });
  }
  if (message.usage.output > 0) {
    metrics.tokenUsage.record(message.usage.output, {
      ...attributes,
      "gen_ai.token.type": "output",
    });
  }
}

function recordSpanException(
  span: Span,
  error: unknown,
  errorType: string,
): void {
  const exception = error instanceof Error ? error : new Error(String(error));
  span.setAttribute("error.type", errorType);
  span.recordException(exception);
}

function assistantErrorMessage(
  model: Model<Api>,
  errorMessage: string,
  aborted = false,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now(),
  };
}
