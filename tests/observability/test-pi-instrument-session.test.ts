/**
 * Tests for `instrumentSession` — the one-call session attach that wires
 * `instrumentStream` + `instrumentAgent` onto a live Pi agent session.
 */

import { describe, expect, it } from "vitest";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { trace, context as otelContext } from "@opentelemetry/api";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  ContextEditAttr,
  CONTEXT_EDIT_EVENT,
  instrumentSession,
  type AgentMeta,
  type InstrumentableAgentSession,
} from "../../packages/introspection-pi/src";

const META: AgentMeta = {
  conversationId: "conv_123",
  agentId: "agent-1",
  agentName: "Test Agent",
};

const MODEL: Model<"anthropic-messages"> = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

function setupTracer() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  return { exporter, provider, tracer: provider.getTracer("pi-test") };
}

function assistantMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Done." }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 50,
      cacheWrite: 5,
      totalTokens: 175,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
}

function mockStreamFn() {
  return () => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: assistantMessage() });
    stream.push({
      type: "done",
      reason: "stop",
      message: assistantMessage(),
    });
    return stream;
  };
}

/**
 * A structural fake session. `streamKey` selects which generation of the
 * stream-function property the fake agent carries.
 */
function fakeSession(streamKey: "streamFn" | "streamFunction") {
  const subscribers: Array<(event: unknown) => void> = [];
  const agent: Record<string, unknown> = {
    state: { tools: [] },
    [streamKey]: mockStreamFn(),
    subscribe(fn: (event: unknown) => void) {
      subscribers.push(fn);
      return () => {
        const idx = subscribers.indexOf(fn);
        if (idx >= 0) subscribers.splice(idx, 1);
      };
    },
  };
  const session = {
    agent,
    sessionManager: { getEntries: () => [] as unknown[] },
  } as unknown as InstrumentableAgentSession;
  return {
    session,
    agent,
    emit: (event: unknown) => {
      for (const fn of [...subscribers]) fn(event);
    },
    callStream: async () => {
      const fn = agent[streamKey] as (
        model: unknown,
        context: unknown,
      ) => ReturnType<ReturnType<typeof mockStreamFn>>;
      await fn(MODEL, {
        messages: [{ role: "user", content: "hi", timestamp: 0 }],
      }).result();
    },
  };
}

describe("instrumentSession", () => {
  it("emits run + chat spans, nested, and detach restores the stream fn", async () => {
    const { exporter, tracer, provider } = setupTracer();
    const fake = fakeSession("streamFunction");
    const original = fake.agent.streamFunction;

    const handle = instrumentSession(fake.session, { tracer, meta: META });
    expect(fake.agent.streamFunction).not.toBe(original);

    fake.emit({ type: "agent_start" });
    await fake.callStream();
    fake.emit({ type: "agent_end", messages: [] });

    handle.detach();
    expect(fake.agent.streamFunction).toBe(original);
    await provider.forceFlush();

    const spans = exporter.getFinishedSpans();
    const run = spans.find((s) => s.name === "invoke_agent Test Agent");
    const chat = spans.find((s) => s.name === "chat claude-sonnet-4-6");
    expect(run).toBeDefined();
    expect(chat).toBeDefined();
    expect(chat?.attributes["gen_ai.conversation.id"]).toBe("conv_123");
    expect(chat?.attributes["gen_ai.usage.output_tokens"]).toBe(20);
    expect(chat?.parentSpanContext?.spanId).toBe(run?.spanContext().spanId);
  });

  it("attaches across the streamFn property generation too", async () => {
    const { exporter, tracer, provider } = setupTracer();
    const fake = fakeSession("streamFn");

    const handle = instrumentSession(fake.session, { tracer, meta: META });
    await fake.callStream();
    handle.detach();
    await provider.forceFlush();

    expect(
      exporter
        .getFinishedSpans()
        .find((s) => s.name === "chat claude-sonnet-4-6"),
    ).toBeDefined();
  });

  it("hosts that own their span topology parent spans themselves", async () => {
    const { exporter, tracer, provider } = setupTracer();
    const fake = fakeSession("streamFunction");

    const turnSpan = tracer.startSpan("host_turn");
    const turnContext = trace.setSpan(otelContext.active(), turnSpan);
    const handle = instrumentSession(fake.session, {
      tracer,
      meta: META,
      runSpans: false,
      getParentContext: () => turnContext,
      extraAttributes: () => ({ "host.tenant": "org-1" }),
    });

    fake.emit({ type: "agent_start" });
    await fake.callStream();
    fake.emit({ type: "agent_end", messages: [] });
    handle.detach();
    turnSpan.end();
    await provider.forceFlush();

    const spans = exporter.getFinishedSpans();
    expect(
      spans.find((s) => s.name.startsWith("invoke_agent")),
    ).toBeUndefined();
    const chat = spans.find((s) => s.name === "chat claude-sonnet-4-6");
    expect(chat?.attributes["host.tenant"]).toBe("org-1");
    expect(chat?.parentSpanContext?.spanId).toBe(turnSpan.spanContext().spanId);
  });
});

describe("instrumentSession context edits", () => {
  const SECRET = "REPLACEMENT-TEXT-NEVER-RECORDED";

  /** A real Pi session manager behind a fake agent, driven call by call. */
  function editedSession() {
    const sessionManager = SessionManager.inMemory();
    const agent: Record<string, unknown> = {
      state: { tools: [] },
      streamFunction: mockStreamFn(),
      subscribe: () => () => {},
    };
    const session = {
      agent,
      sessionManager,
    } as unknown as InstrumentableAgentSession;
    const append = (message: object) =>
      sessionManager.appendMessage(message as Message);
    const call = async () => {
      const fn = agent.streamFunction as (
        model: unknown,
        context: unknown,
      ) => ReturnType<ReturnType<typeof mockStreamFn>>;
      await fn(MODEL, {
        messages: [{ role: "user", content: "hi", timestamp: 0 }],
      }).result();
    };
    return { session, sessionManager, append, call };
  }

  const toolCallMessage = {
    ...assistantMessage(),
    stopReason: "toolUse",
    content: [
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } },
    ],
  };
  const toolResult = {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    content: [{ type: "text", text: "0123456789" }],
    isError: false,
    timestamp: 0,
  };

  async function chatSpans(
    run: (fake: ReturnType<typeof editedSession>) => Promise<void>,
  ) {
    const { exporter, tracer, provider } = setupTracer();
    const fake = editedSession();
    const handle = instrumentSession(fake.session, {
      tracer,
      meta: META,
      runSpans: false,
    });
    await run(fake);
    handle.detach();
    await provider.forceFlush();
    return exporter
      .getFinishedSpans()
      .filter((span) => span.name.startsWith("chat "));
  }

  it("records edits made before the previous output, without their text", async () => {
    let userId = "";
    let resultId = "";
    const spans = await chatSpans(async (fake) => {
      userId = fake.append({ role: "user", content: "read a", timestamp: 0 });
      await fake.call();
      fake.append(toolCallMessage);
      resultId = fake.append(toolResult);
      await fake.call();
      fake.append(assistantMessage());
      fake.append({ role: "user", content: "next", timestamp: 0 });
      fake.sessionManager.appendContextEdit(resultId, null);
      fake.sessionManager.appendContextEdit(userId, { content: SECRET });
      await fake.call();
    });

    expect(spans).toHaveLength(3);
    for (const span of spans.slice(0, 2)) {
      expect(
        Object.keys(span.attributes).filter((key) =>
          key.startsWith("introspection.context_edit"),
        ),
      ).toEqual([]);
      expect(span.events).toEqual([]);
    }
    const third = spans[2]!;
    expect(third.attributes[ContextEditAttr.COUNT]).toBe(2);
    expect(third.attributes[ContextEditAttr.OMITTED]).toBe(1);
    expect(third.attributes[ContextEditAttr.REPLACED]).toBe(1);
    expect(third.attributes[ContextEditAttr.ACTIVE]).toBe(2);
    expect(third.attributes[ContextEditAttr.TOUCHES_LAST_OUTPUT]).toBe(false);
    expect(third.events.map((event) => [event.name, event.attributes])).toEqual(
      [
        [
          CONTEXT_EDIT_EVENT,
          {
            [ContextEditAttr.TARGET_ID]: resultId,
            [ContextEditAttr.KIND]: "omit",
            [ContextEditAttr.TARGET_ROLE]: "toolResult",
            [ContextEditAttr.TARGET_TOOL_NAME]: "read",
            [ContextEditAttr.CHARS_BEFORE]: 10,
            [ContextEditAttr.CHARS_AFTER]: 0,
          },
        ],
        [
          CONTEXT_EDIT_EVENT,
          {
            [ContextEditAttr.TARGET_ID]: userId,
            [ContextEditAttr.KIND]: "replace",
            [ContextEditAttr.TARGET_ROLE]: "user",
            [ContextEditAttr.CHARS_BEFORE]: 6,
            [ContextEditAttr.CHARS_AFTER]: SECRET.length,
          },
        ],
      ],
    );
    expect(JSON.stringify([third.attributes, third.events])).not.toContain(
      SECRET,
    );
  });

  it("flags an edit to the previous call's output, and keeps counting active edits", async () => {
    const spans = await chatSpans(async (fake) => {
      const userId = fake.append({ role: "user", content: "go", timestamp: 0 });
      await fake.call();
      const outputId = fake.append(toolCallMessage);
      fake.append(toolResult);
      fake.sessionManager.appendContextEdit(userId, null);
      await fake.call();
      fake.append(assistantMessage());
      fake.sessionManager.appendContextEdit(outputId, null);
      await fake.call();
      await fake.call();
    });

    expect(
      spans.map((span) => [
        span.attributes[ContextEditAttr.COUNT],
        span.attributes[ContextEditAttr.ACTIVE],
        span.attributes[ContextEditAttr.TOUCHES_LAST_OUTPUT],
      ]),
    ).toEqual([
      [undefined, undefined, undefined],
      [1, 1, false],
      // The first call's output now precedes the second's, which is the
      // output a processor window starts after: it stays untouched.
      [1, 2, false],
      [undefined, 2, undefined],
    ]);
  });

  it("flags an omit of the output the previous call just returned", async () => {
    const spans = await chatSpans(async (fake) => {
      fake.append({ role: "user", content: "go", timestamp: 0 });
      await fake.call();
      const failed = fake.append({
        ...assistantMessage(),
        stopReason: "error",
        errorMessage: "overloaded",
      });
      // What Pi appends before retrying a failed attempt.
      fake.sessionManager.appendContextEdit(failed, null);
      await fake.call();
    });

    expect(spans[1]?.attributes[ContextEditAttr.TOUCHES_LAST_OUTPUT]).toBe(
      true,
    );
    expect(spans[1]?.events[0]?.attributes?.[ContextEditAttr.TARGET_ROLE]).toBe(
      "assistant",
    );
  });

  it("does not report edits already in the session when it attaches", async () => {
    const { exporter, tracer, provider } = setupTracer();
    const fake = editedSession();
    const id = fake.append({ role: "user", content: "go", timestamp: 0 });
    fake.sessionManager.appendContextEdit(id, { content: "went" });
    const handle = instrumentSession(fake.session, {
      tracer,
      meta: META,
      runSpans: false,
    });
    await fake.call();
    handle.detach();
    await provider.forceFlush();
    const [span] = exporter.getFinishedSpans();
    expect(span?.attributes[ContextEditAttr.COUNT]).toBeUndefined();
    expect(span?.attributes[ContextEditAttr.ACTIVE]).toBe(1);
  });
});
