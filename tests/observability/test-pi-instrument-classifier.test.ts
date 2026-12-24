/** `decide` spans for decision (classifier) models called through Pi. */

import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { context as otelContext, trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
} from "@earendil-works/pi-ai";
import { DecisionDriver } from "@introspection-sdk/browser-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  instrumentClassifier,
  instrumentSession,
  scrubGenAiContent,
  type ClassifierHost,
  type InstrumentableAgentSession,
} from "../../packages/introspection-pi/src";

const META = { conversationId: "conv_1", agentId: "a", agentName: "Agent" };

const model = (provider: string, id: string) =>
  ({
    type: "classifier",
    provider,
    id,
    api: "typesafe-system-one",
    baseUrl: `https://${provider}.example.com/v1`,
  }) as unknown as ClassifierModel<ClassifierApi>;

const CONTEXT: ClassifierContext = {
  state: { page: "private page text" },
  questions: {
    operation: {
      type: "choice",
      instructions: "What next?",
      criteria: { CLICK: "Click it", DONE: "Finished" },
    },
    safe: {
      type: "bool",
      instructions: "Is it safe?",
      criteria: { true: "yes", false: "no" },
    },
    quality: { type: "score", instructions: "How good?", criteria: ["a", "b"] },
  },
};

const ANSWERS: ClassifierResult["answers"] = {
  operation: {
    type: "choice",
    choice: "CLICK",
    probabilities: { CLICK: 0.9, DONE: 0.1 },
    confidence: 0.9,
  },
  safe: { type: "bool", probability: 0.75 },
  quality: { type: "score", score: 0.4, confidence: 0.6 },
};

class Host implements ClassifierHost {
  outcome: Partial<ClassifierResult> = {};
  thrown?: Error;
  async classify(
    m: ClassifierModel<ClassifierApi>,
    _context: ClassifierContext,
  ): Promise<ClassifierResult> {
    if (this.thrown) throw this.thrown;
    return {
      api: m.api,
      provider: m.provider,
      model: m.id,
      answers: ANSWERS,
      responseId: "resp_1",
      usage: {
        input: 100,
        output: 20,
        cacheRead: 5,
        cacheWrite: 0,
        totalTokens: 125,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      },
      stopReason: "stop",
      timestamp: 0,
      ...this.outcome,
    };
  }
}

function setup() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  return {
    tracer: provider.getTracer("t"),
    spans: () => exporter.getFinishedSpans(),
  };
}

const contexts = new AsyncLocalStorageContextManager();
beforeAll(() => {
  otelContext.setGlobalContextManager(contexts.enable());
});
afterAll(() => {
  otelContext.disable();
});

describe("instrumentClassifier", () => {
  it.each(["typesafe", "openai"])(
    "records every question and answer of a %s call",
    async (provider) => {
      const { tracer, spans } = setup();
      const host = new Host();
      instrumentClassifier(host, {
        tracer,
        meta: META,
        attributes: () => ({ "introspection.byok": true }),
      });

      const result = await host.classify(model(provider, "m-1"), CONTEXT);

      expect(result.answers).toEqual(ANSWERS);
      expect(spans()).toHaveLength(1);
      const { name, attributes } = spans()[0]!;
      expect(name).toBe("decide m-1");
      expect(attributes).toMatchObject({
        "gen_ai.operation.name": "decide",
        "gen_ai.provider.name": provider,
        "gen_ai.request.model": "m-1",
        "gen_ai.conversation.id": "conv_1",
        "gen_ai.usage.input_tokens": 105,
        "gen_ai.usage.output_tokens": 20,
        "gen_ai.cost.usd": 0.01,
        "introspection.byok": true,
      });
      const read = (key: string) => JSON.parse(attributes[key] as string);
      expect(read("introspection.decision.questions")).toEqual(
        CONTEXT.questions,
      );
      expect(read("introspection.decision.answers")).toEqual(ANSWERS);
      expect(JSON.stringify(attributes)).not.toContain("private page text");
      expect(attributes).not.toHaveProperty("gen_ai.response.id");
    },
  );

  it("nests a call under the tool that made it", async () => {
    const { tracer, spans } = setup();
    const host = new Host();
    const run = tracer.startSpan("run");
    instrumentClassifier(host, {
      tracer,
      getParentContext: () => trace.setSpan(otelContext.active(), run),
    });
    const tool = tracer.startSpan("execute_tool browser");
    await otelContext.with(trace.setSpan(otelContext.active(), tool), () =>
      host.classify(model("typesafe", "jev-latest"), CONTEXT),
    );
    await host.classify(model("typesafe", "jev-latest"), CONTEXT);

    expect(spans().map((s) => s.parentSpanContext?.spanId)).toEqual([
      tool.spanContext().spanId,
      run.spanContext().spanId,
    ]);
  });

  it("adds to the span of a call the browser driver already records", async () => {
    const { tracer, spans } = setup();
    const host = new Host();
    instrumentClassifier(host, {
      tracer,
      attributes: ({ provider }) => ({
        "introspection.byok": provider !== "typesafe",
      }),
    });
    let asked: ClassifierContext | undefined;
    const driver = new DecisionDriver({
      telemetry: {
        tracer,
        attributes: () => ({ "introspection.byok": true }),
      },
      models: [
        {
          provider: "typesafe",
          model: "jev-latest",
          ask: (request: ClassifierContext) => {
            asked = request;
            return host.classify(model("typesafe", "jev-latest"), request);
          },
        } as never,
      ],
    });
    await driver
      .decide({
        goal: "g",
        observation: {
          version: "browser.v1",
          tab_id: "t1",
          url: "https://x.test",
          title: "X",
          text: "",
          scroll: { y: 0, height: 600, viewport: 600 },
          elements: [
            { element: "el_1", role: "button", name: "Go", actions: ["click"] },
            {
              element: "el_2",
              role: "textbox",
              name: "Code",
              value: "one-time 4821",
              actions: ["type"],
            },
          ],
          next_cursor: null,
        },
        table: "",
        history: [],
        step: 0,
      })
      .catch(() => undefined);

    expect(spans()).toHaveLength(1);
    const { name, attributes } = spans()[0]!;
    expect(name).toBe("decide jev-latest");
    expect(attributes["introspection.byok"]).toBe(false);
    expect(JSON.stringify(asked?.questions)).toContain("one-time 4821");
    expect(attributes["introspection.decision.questions"]).toContain('"Code"');
    expect(JSON.stringify(attributes)).not.toContain("one-time 4821");
    expect(
      JSON.parse(attributes["introspection.decision.answers"] as string),
    ).toEqual(ANSWERS);
  });

  it("records failures, cancellation and missing usage", async () => {
    const { tracer, spans } = setup();
    const host = new Host();
    instrumentClassifier(host, { tracer });
    const ask = () => host.classify(model("typesafe", "jev-latest"), CONTEXT);

    host.outcome = { stopReason: "error", errorMessage: "HTTP 429 slow down" };
    await ask();
    host.outcome = { stopReason: "aborted" };
    await ask();
    host.outcome = { usage: undefined };
    await ask();
    host.thrown = new TypeError("bad");
    await expect(ask()).rejects.toThrow("bad");

    const [error, aborted, unmetered, thrown] = spans();
    expect(error).toMatchObject({
      status: { code: 2 },
      attributes: { "error.type": "429" },
    });
    expect(aborted).toMatchObject({
      status: { code: 0 },
      attributes: { "introspection.termination_reason": "cancelled" },
    });
    expect(unmetered!.attributes["introspection.usage.missing"]).toBe(true);
    expect(thrown!.attributes["error.type"]).toBe("TypeError");
  });

  it("records a call once however often it is attached, and detaches", async () => {
    const { tracer, spans } = setup();
    const host = new Host();
    const first = instrumentClassifier(host, { tracer });
    const second = instrumentClassifier(host, { tracer });
    await host.classify(model("typesafe", "jev-latest"), CONTEXT);
    expect(spans()).toHaveLength(1);

    second();
    await host.classify(model("typesafe", "jev-latest"), CONTEXT);
    expect(spans()).toHaveLength(2);

    first();
    expect(Object.hasOwn(host, "classify")).toBe(false);
    await host.classify(model("typesafe", "jev-latest"), CONTEXT);
    expect(spans()).toHaveLength(2);
  });

  it("is attached by instrumentSession, whose key ownership it can override", async () => {
    const { tracer, spans } = setup();
    const host = new Host();
    const session = {
      agent: {
        state: { tools: [] },
        streamFunction() {},
        subscribe: () => () => {},
      },
      sessionManager: { getEntries: () => [] },
      modelRuntime: host,
    } as unknown as InstrumentableAgentSession;
    const handle = instrumentSession(session, {
      tracer,
      meta: META,
      extraAttributes: () => ({ "introspection.byok": false, tenant: "t" }),
      classifierAttributes: ({ provider }) => ({
        "introspection.byok": provider === "typesafe",
      }),
    });
    await host.classify(model("typesafe", "jev-latest"), CONTEXT);
    handle.detach();
    await host.classify(model("typesafe", "jev-latest"), CONTEXT);

    expect(spans()).toHaveLength(1);
    expect(spans()[0]!.attributes).toMatchObject({
      "introspection.byok": true,
      tenant: "t",
    });
  });

  it("drops the questions and answers when content is scrubbed", async () => {
    const { tracer, spans } = setup();
    const host = new Host();
    instrumentClassifier(host, { tracer });
    await host.classify(model("typesafe", "jev-latest"), CONTEXT);
    const { attributes } = scrubGenAiContent(spans()[0]!);
    expect(Object.keys(attributes).join()).not.toContain("decision");
    expect(attributes["gen_ai.usage.output_tokens"]).toBe(20);
  });

  it("keeps form values out of questions asked as text", async () => {
    const { tracer, spans } = setup();
    const host = new Host();
    instrumentClassifier(host, { tracer });
    const field = JSON.stringify({ element: "Code", current_value: "4821" });
    const questions = {
      type_target: {
        type: "choice" as const,
        instructions: "Which field?",
        criteria: { el_1: field, el_2: field.slice(0, -1), el_3: "Go" },
      },
    };
    await host.classify(model("typesafe", "jev-latest"), {
      ...CONTEXT,
      questions,
    });
    const recorded = spans()[0]!.attributes[
      "introspection.decision.questions"
    ] as string;
    expect(JSON.parse(recorded).type_target.criteria).toEqual({
      el_1: JSON.stringify({ element: "Code" }),
      el_2: "(omitted)",
      el_3: "Go",
    });
  });
});
