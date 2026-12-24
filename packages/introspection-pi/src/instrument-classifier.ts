/**
 * Emits one `decide {model}` span per call to a classifier (decision) model
 * through Pi, whichever provider answers it. One call can ask several
 * questions; the span carries all of them and every answer's probabilities.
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
import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierOptions,
  ClassifierResult,
} from "@earendil-works/pi-ai";
import {
  DecisionAttr,
  GenAi,
  GenAiSpanName,
  IntrospectionAttr,
  RECORDED_CALL_KEY,
} from "@introspection-sdk/types";
import { serverAttributes, type AgentMeta } from "./attributes.js";
import { classifyErrorType, classifyThrownErrorType } from "./error-type.js";
import { genAiMetrics, type GenAiMetrics } from "./metrics.js";

type AnyClassifierModel = ClassifierModel<ClassifierApi>;

/** Pi's `ModelRuntime`, `Models`, or anything else that answers `classify()`. */
export interface ClassifierHost {
  classify(
    model: AnyClassifierModel,
    context: ClassifierContext,
    options?: ClassifierOptions,
  ): Promise<ClassifierResult>;
}

export interface InstrumentClassifierOptions {
  tracer: Tracer;
  /** Span identity; omit for a call made outside an agent. */
  meta?: AgentMeta;
  meter?: Meter;
  /** Parent used when no span is active; a call made by a tool nests under the tool's span. */
  getParentContext?: () => OtelContext | null | undefined;
  /** Host attributes per call, such as whose key the provider was called with. */
  attributes?: (model: AnyClassifierModel) => Attributes;
}

const instrumented = new WeakSet<object>();

/**
 * Wrap `host.classify` until the returned function is called. A host that is
 * already instrumented is left alone, so a call is never recorded twice.
 */
export function instrumentClassifier(
  host: ClassifierHost,
  opts: InstrumentClassifierOptions,
): () => void {
  if (instrumented.has(host)) return () => {};
  instrumented.add(host);
  const original = Object.getOwnPropertyDescriptor(host, "classify");
  const classify = host.classify.bind(host);
  const metrics = opts.meter ? genAiMetrics(opts.meter) : undefined;

  host.classify = async (model, context, options) => {
    const active = otelContext.active();
    const recorded = active.getValue(RECORDED_CALL_KEY) as Span | undefined;
    if (recorded) {
      recorded.setAttributes({
        ...opts.attributes?.(model),
        [DecisionAttr.QUESTIONS]: questionsText(context),
      });
      const result = await classify(model, context, options);
      if (result.stopReason === "stop")
        recorded.setAttribute(
          DecisionAttr.ANSWERS,
          JSON.stringify(result.answers),
        );
      return result;
    }
    const parent = trace.getSpan(active)
      ? active
      : (opts.getParentContext?.() ?? active);
    const span = opts.tracer.startSpan(
      GenAiSpanName.decide(model.id),
      {
        kind: SpanKind.CLIENT,
        attributes: {
          ...requestAttributes(model, context, opts.meta),
          ...opts.attributes?.(model),
        },
      },
      parent,
    );
    const startedAt = performance.now();
    let errorType: string | undefined;
    try {
      const result = await otelContext.with(trace.setSpan(parent, span), () =>
        classify(model, context, options),
      );
      errorType = finish(span, result);
      recordTokens(metrics, model, result);
      return result;
    } catch (error) {
      errorType = classifyThrownErrorType(error);
      fail(span, errorType, error instanceof Error ? error.message : undefined);
      throw error;
    } finally {
      span.end();
      metrics?.operationDuration.record(
        (performance.now() - startedAt) / 1000,
        {
          ...metricAttributes(model),
          ...(errorType ? { "error.type": errorType } : {}),
        },
      );
    }
  };

  return () => {
    instrumented.delete(host);
    if (original) Object.defineProperty(host, "classify", original);
    else delete (host as Partial<ClassifierHost>).classify;
  };
}

function requestAttributes(
  model: AnyClassifierModel,
  context: ClassifierContext,
  meta: AgentMeta | undefined,
): Attributes {
  return {
    ...(meta
      ? {
          [GenAi.CONVERSATION_ID]: meta.conversationId,
          [GenAi.AGENT_ID]: meta.agentId,
          [GenAi.AGENT_NAME]: meta.agentName,
        }
      : {}),
    [GenAi.OPERATION_NAME]: "decide",
    [GenAi.PROVIDER_NAME]: model.provider,
    [GenAi.REQUEST_MODEL]: model.id,
    ...serverAttributes(model.baseUrl),
    [DecisionAttr.QUESTIONS]: questionsText(context),
  };
}

/** Without what a form already holds, which the browser driver gives the model for each field. */
function questionsText(context: ClassifierContext): string {
  return JSON.stringify(context.questions, withoutFieldValues);
}

/** A model that takes only text gets a field's details as a JSON string, so those are searched too. */
function withoutFieldValues(key: string, value: unknown): unknown {
  if (key === "current_value") return undefined;
  if (typeof value !== "string" || !value.includes("current_value"))
    return value;
  try {
    return JSON.stringify(JSON.parse(value), withoutFieldValues);
  } catch {
    return "(omitted)";
  }
}

/** Record the outcome; returns the `error.type` of a failed call. */
function finish(span: Span, result: ClassifierResult): string | undefined {
  // `gen_ai.response.id` is left out: the platform matches it to chat history.
  span.setAttribute(GenAi.RESPONSE_MODEL, result.model);
  const { usage } = result;
  if (usage) {
    // Semconv: both cache counts are subsets of the input total.
    span.setAttribute(
      GenAi.USAGE_INPUT_TOKENS,
      usage.input + usage.cacheRead + usage.cacheWrite,
    );
    span.setAttribute(GenAi.USAGE_OUTPUT_TOKENS, usage.output);
    if (usage.cacheRead > 0)
      span.setAttribute(GenAi.USAGE_CACHE_READ_INPUT_TOKENS, usage.cacheRead);
    if (usage.cacheWrite > 0)
      span.setAttribute(
        GenAi.USAGE_CACHE_CREATION_INPUT_TOKENS,
        usage.cacheWrite,
      );
    if (usage.cost?.total) span.setAttribute(GenAi.COST_USD, usage.cost.total);
  }
  if (result.stopReason === "aborted") {
    span.setAttribute(IntrospectionAttr.TERMINATION_REASON, "cancelled");
    return undefined;
  }
  if (result.stopReason === "error") {
    const type = classifyErrorType(result.errorMessage, "model_error");
    fail(span, type, result.errorMessage);
    return type;
  }
  span.setAttribute(DecisionAttr.ANSWERS, JSON.stringify(result.answers));
  // Usage that billing would read as zero must be findable.
  if (!usage) span.setAttribute(IntrospectionAttr.USAGE_MISSING, true);
  return undefined;
}

function fail(span: Span, type: string, message: string | undefined): void {
  span.setAttribute("error.type", type);
  span.setStatus({
    code: SpanStatusCode.ERROR,
    ...(message ? { message } : {}),
  });
}

function metricAttributes(model: AnyClassifierModel): Attributes {
  return {
    [GenAi.OPERATION_NAME]: "decide",
    [GenAi.PROVIDER_NAME]: model.provider,
    [GenAi.REQUEST_MODEL]: model.id,
  };
}

function recordTokens(
  metrics: GenAiMetrics | undefined,
  model: AnyClassifierModel,
  { usage }: ClassifierResult,
): void {
  if (!metrics || !usage) return;
  const attributes = metricAttributes(model);
  metrics.tokenUsage.record(usage.input + usage.cacheRead + usage.cacheWrite, {
    ...attributes,
    "gen_ai.token.type": "input",
  });
  metrics.tokenUsage.record(usage.output, {
    ...attributes,
    "gen_ai.token.type": "output",
  });
}
