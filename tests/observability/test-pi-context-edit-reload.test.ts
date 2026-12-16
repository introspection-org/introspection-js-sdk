/**
 * A Pi session whose context was edited reloads to the context it was
 * sending, from Pi's own session file and from the telemetry, and the
 * processor's new-message windows over its chat spans still reproduce the
 * unedited conversation.
 *
 * A real pi-coding-agent `AgentSession` runs scripted turns: the model is a
 * scripted stream function in place of the provider (no network), so every
 * request's context is captured exactly as Pi built it.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Message,
  type ToolCall,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  SessionManager as PiSessionManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  ContextEditAttr,
  instrumentSession,
  restoreSession,
  type InputMessage,
  type OutputMessage,
} from "@introspection-sdk/introspection-pi";
import { installTestOTelGlobals } from "../polly-setup";
import { piTracing, type PiTracing } from "./pi-fixtures";
import { restoreInput } from "./pi-restore-fixtures";

const MARKER = "STEP-TWO-1500";
const REPLACEMENT = "step 1: summarised";
const SESSION_ID = "00000000-0000-7000-8000-00000000c0de";

/** What the scripted model answers on the call after `context`. */
type Script = (context: { messages: readonly Message[] }) => AssistantMessage;

let tracing: PiTracing;
let disposeOTel: () => void;
let dir: string;
const open: Array<() => void> = [];

beforeEach(() => {
  disposeOTel = installTestOTelGlobals();
  tracing = piTracing();
  dir = mkdtempSync(join(tmpdir(), "pi-context-edit-"));
  process.env.ANTHROPIC_API_KEY ??= "test-key";
});

afterEach(async () => {
  for (const dispose of open.splice(0)) dispose();
  await tracing.provider.shutdown();
  disposeOTel();
  rmSync(dir, { recursive: true, force: true });
});

function reply(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((part) => part.type === "toolCall")
      ? "toolUse"
      : "stop",
    timestamp: 1_700_000_000_000,
  };
}

const step = (n: number): AssistantMessage =>
  reply([
    { type: "toolCall", id: `call-${n}`, name: "step", arguments: { n } },
  ] as ToolCall[]);

/**
 * The model: during a run that asks for steps it calls step 1, 2 and 3 in
 * turn, then answers; any other prompt is answered with its own text.
 */
const script: Script = ({ messages }) => {
  const results = messages.filter((m) => m.role === "toolResult").length;
  const last = messages.at(-1);
  if (last?.role === "user") {
    const text = JSON.stringify(last.content);
    return text.includes("steps")
      ? step(1)
      : reply([{ type: "text", text: `ok: ${text.length}` }]);
  }
  if (last?.role === "toolResult") {
    const n = Number(last.toolCallId.split("-")[1]);
    return n < 3
      ? step(n + 1)
      : reply([{ type: "text", text: `done after ${results}` }]);
  }
  throw new Error(`unscripted request after ${last?.role}`);
};

async function stepTool(): Promise<ToolDefinition> {
  const { Type } = await import("typebox");
  return {
    name: "step",
    label: "Step",
    description: "Run one numbered step.",
    parameters: Type.Object({ n: Type.Number() }),
    execute: async (_id, params) => {
      const n = (params as { n: number }).n;
      const text =
        n === 2
          ? `${MARKER} ${"x".repeat(1500)}`
          : `step ${n}: ${"y".repeat(40)}`;
      return { content: [{ type: "text", text }], details: {} };
    },
  };
}

interface Live {
  session: AgentSession;
  /** Every request's messages, as Pi built them. */
  requests: Message[][];
  conversationId: string;
}

async function startSession(
  conversationId: string,
  sessionManager: PiSessionManager,
): Promise<Live> {
  const { createAgentSession, DefaultResourceLoader, SettingsManager } =
    await import("@earendil-works/pi-coding-agent");
  const { getBuiltinModel } =
    await import("@earendil-works/pi-ai/providers/all");
  const cwd = join(dir, "cwd");
  mkdirSync(join(cwd, ".agent"), { recursive: true });
  const settingsManager = SettingsManager.inMemory({
    cacheWarming: "off",
    compaction: { enabled: false, keepRecentTokens: 1 },
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: join(cwd, ".agent"),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "You run numbered steps.",
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: join(cwd, ".agent"),
    model: getBuiltinModel("anthropic", "claude-sonnet-4-6"),
    thinkingLevel: "off",
    noTools: "builtin",
    customTools: [await stepTool()],
    resourceLoader,
    sessionManager,
    settingsManager,
  });

  const requests: Message[][] = [];
  const agent = session.agent as unknown as {
    streamFunction: (model: unknown, context: unknown) => unknown;
  };
  agent.streamFunction = (_model, context) => {
    const messages = (context as { messages: Message[] }).messages;
    requests.push(structuredClone(messages));
    const message = script({ messages });
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: message.stopReason, message } as never);
    return stream;
  };
  const handle = instrumentSession(session, {
    tracer: tracing.provider.getTracer("pi-context-edit"),
    meta: { conversationId, agentId: conversationId, agentName: "Steps" },
  });
  open.push(() => {
    handle.detach();
    session.dispose();
  });
  return { session, requests, conversationId };
}

async function chatSpans(conversationId: string): Promise<ReadableSpan[]> {
  await tracing.provider.forceFlush();
  return tracing
    .spansFor("chat")
    .filter((s) => s.attributes["gen_ai.conversation.id"] === conversationId)
    .sort(
      (a, b) =>
        a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1],
    );
}

function json<T>(span: ReadableSpan, key: string): T {
  return JSON.parse(span.attributes[key] as string) as T;
}

/** What a request sent, as the chat span records it: provider-visible parts only. */
function request(span: ReadableSpan) {
  return {
    system: span.attributes["gen_ai.system_instructions"],
    tools: span.attributes["gen_ai.tool.definitions"],
    messages: json<InputMessage[]>(span, "gen_ai.input.messages"),
  };
}

function outputs(span: ReadableSpan): InputMessage[] {
  return json<OutputMessage[]>(span, "gen_ai.output.messages").map(
    ({ role, parts }) => ({ role, parts: parts ?? [] }) as InputMessage,
  );
}

/** The processor's `after_last_assistant` (apps/processor/src/conversation/manager.rs). */
function afterLastAssistant(
  history: readonly InputMessage[],
  lastOutput: string | undefined,
): number {
  let decided = history;
  const last = history.at(-1);
  if (last?.role === "assistant") {
    if (lastOutput === JSON.stringify(last)) return history.length;
    decided = history.slice(0, -1);
  }
  for (let i = decided.length - 1; i >= 0; i--) {
    if (decided[i]!.role === "assistant") return i + 1;
  }
  return 0;
}

/**
 * Run the edited conversation: a run of three steps, then context edits as
 * an extension appends them, then two more turns.
 */
async function editedConversation(live: Live) {
  const manager = live.session.sessionManager;
  await live.session.prompt("Run the steps.");
  const entries = manager.getBranch();
  const find = (predicate: (message: Message) => boolean) => {
    const entry = entries.find(
      (e) => e.type === "message" && predicate(e.message as Message),
    );
    if (!entry) throw new Error("entry not found");
    return entry.id;
  };
  const callOf = (n: number) =>
    find(
      (m) =>
        m.role === "assistant" &&
        m.content.some((p) => p.type === "toolCall" && p.id === `call-${n}`),
    );
  const resultOf = (n: number) =>
    find((m) => m.role === "toolResult" && m.toolCallId === `call-${n}`);

  manager.appendContextEdit(callOf(2), null);
  manager.appendContextEdit(resultOf(2), null);
  manager.appendContextEdit(resultOf(1), { content: REPLACEMENT });
  live.session.refreshContext();

  await live.session.prompt("Summarise.");
  await live.session.prompt("Anything else?");
}

describe("reloading a Pi session with context edits", () => {
  it("records the edits, reloads to what it sent, and keeps processor windows whole", async () => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const sessionDir = join(dir, "sessions");
    const live = await startSession(
      "live",
      SessionManager.create(join(dir, "cwd"), sessionDir, { id: SESSION_ID }),
    );
    await editedConversation(live);

    const spans = await chatSpans("live");
    // 4 model calls for the steps run, then one per turn.
    expect(spans).toHaveLength(6);
    const lastSent = request(spans.at(-1)!);
    const lastText = JSON.stringify(lastSent.messages);
    expect(lastText).not.toContain(MARKER);
    expect(lastText).toContain(REPLACEMENT);
    expect(live.requests).toHaveLength(6);
    expect(JSON.stringify(live.requests.at(-1))).not.toContain(MARKER);

    // The first request after the edits records them; none touch the output
    // the previous call returned.
    expect(spans[4]!.attributes[ContextEditAttr.COUNT]).toBe(3);
    expect(spans[4]!.attributes[ContextEditAttr.OMITTED]).toBe(2);
    expect(spans[4]!.attributes[ContextEditAttr.REPLACED]).toBe(1);
    expect(spans[4]!.attributes[ContextEditAttr.TOUCHES_LAST_OUTPUT]).toBe(
      false,
    );
    expect(spans[5]!.attributes[ContextEditAttr.ACTIVE]).toBe(3);
    expect(spans[4]!.events).toHaveLength(3);

    // Window check: what the processor records per call, joined across calls,
    // is the unedited conversation, the marker exactly once.
    let lastOutput: string | undefined;
    const recorded: InputMessage[] = [];
    for (const span of spans) {
      const history = json<InputMessage[]>(span, "gen_ai.input.messages");
      recorded.push(...history.slice(afterLastAssistant(history, lastOutput)));
      const output = outputs(span);
      recorded.push(...output);
      lastOutput = JSON.stringify(output.at(-1));
    }
    const { messagesToInputMessages } =
      await import("@introspection-sdk/introspection-pi");
    const original = messagesToInputMessages(
      live.session.sessionManager
        .getBranch()
        .flatMap((e) => (e.type === "message" ? [e.message as Message] : []))
        .filter((m) => m.role !== "system"),
    );
    // Inputs name an assistant message's provider and model; outputs do not.
    const comparable = (messages: readonly InputMessage[]) =>
      messages.map(({ role, parts }) => ({ role, parts }));
    expect(comparable(recorded)).toEqual(comparable(original));
    expect(JSON.stringify(recorded).split(MARKER)).toHaveLength(2);

    // Reload A: Pi's session file, reopened in a fresh session.
    const file = live.session.sessionManager.getSessionFile();
    expect(file).toBeDefined();
    const reopened = await startSession(
      "reopened",
      SessionManager.open(file!, sessionDir),
    );
    const reopenedContext = JSON.stringify(
      reopened.session.agent.state.messages,
    );
    expect(reopenedContext).not.toContain(MARKER);
    expect(reopenedContext).toContain(REPLACEMENT);

    // Reload B: the telemetry, restored as the runtime does.
    const input = await restoreInput(tracing, "live");
    const restored = await startSession(
      "restored",
      SessionManager.inMemory(join(dir, "cwd"), { id: SESSION_ID }),
    );
    await restoreSession(restored.session, input.inputMessages, {
      toolLoadouts: input.toolLoadouts,
    });

    const NEXT = "One more thing.";
    for (const session of [live, reopened, restored]) {
      await session.session.prompt(NEXT);
    }
    const [liveNext, reopenedNext, restoredNext] = await Promise.all(
      ["live", "reopened", "restored"].map(async (id) =>
        request((await chatSpans(id)).at(-1)!),
      ),
    );

    // The live session's next request extends its last one by exactly its
    // last output and the new prompt.
    expect(comparable(liveNext!.messages)).toEqual(
      comparable([
        ...lastSent.messages,
        ...outputs(spans.at(-1)!),
        { role: "user", parts: [{ type: "text", content: NEXT }] },
      ]),
    );
    expect(JSON.stringify(liveNext)).not.toContain(MARKER);
    expect(reopenedNext).toEqual(liveNext);
    expect(restoredNext).toEqual(liveNext);
    // Pi's own reload rebuilds the very messages, all but their clocks;
    // the restore rebuilds what the provider is sent (usage and stop reasons
    // are not recorded on the spans, and never reach the provider).
    const unclocked = (messages: unknown) =>
      JSON.stringify(messages, (key, value: unknown) =>
        key === "timestamp" ? undefined : value,
      );
    expect(unclocked(reopened.requests.at(-1))).toBe(
      unclocked(live.requests.at(-1)),
    );
    expect(JSON.stringify(restored.session.agent.state.messages)).toContain(
      REPLACEMENT,
    );
  });
});
