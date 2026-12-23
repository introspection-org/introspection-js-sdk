# introspection-pi

Introspection observability extension for the
[Pi Agent SDK](https://github.com/badlogic/pi-mono) — emits OpenTelemetry
[GenAI semantic-convention](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
spans for chat completions and tool execution.

## Installation

```bash
npm install @introspection-sdk/introspection-pi \
  @opentelemetry/api \
  @earendil-works/pi-ai \
  @earendil-works/pi-agent-core
```

## Usage

### One-call session attach

Hosts holding a live coding-agent session (an object exposing `agent` and
`sessionManager`) attach everything at once — chat spans through the
wrapped stream function, `execute_tool` spans per tool call, one
`invoke_agent` span per run that the others nest under, and structural
compaction and context-edit detection from the session tree:

```ts
import { trace } from "@opentelemetry/api";
import { instrumentSession } from "@introspection-sdk/introspection-pi";

const handle = instrumentSession(session, {
  tracer: trace.getTracer("my-app"),
  meta: { conversationId, agentId, agentName },
});

// Later, on shutdown — restores the stream function, finalizes open spans:
handle.detach();
```

Hosts that already create their own turn/run spans keep their topology:

```ts
instrumentSession(session, {
  tracer,
  meta,
  runSpans: false,
  getParentContext: () => currentTurnContext,
  abortTerminationReason: () => (userRequestedStop ? "cancelled" : null),
  extraAttributes: () => ({ "tenant.id": tenantId }),
});
```

A host that registers MCP tools names the server behind each one, so its
`execute_tool` span carries `mcp.server.id`, `mcp.tool.name` and
`mcp.server.binding`. The lookup is read when the span starts; a tool it returns
nothing for carries none of them:

```ts
instrumentSession(session, {
  tracer,
  meta,
  mcpTool: (toolName) => mcpTools.get(toolName),
});
```

Decision (classifier) models called through the session's model runtime are
recorded too. When one is reached with a different key than the agent's own
model, say so with `classifierAttributes`:

```ts
instrumentSession(session, {
  tracer,
  meta,
  classifierAttributes: (model) => ({
    "introspection.byok": !managedProviders.has(model.provider),
  }),
});
```

Outside a session, wrap whatever makes the call:
`const detach = instrumentClassifier(models, { tracer })`.

### Composing the pieces yourself

```ts
import { trace } from "@opentelemetry/api";
import { Agent } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
  instrumentAgent,
  instrumentStream,
  type AgentMeta,
} from "@introspection-sdk/introspection-pi";

const tracer = trace.getTracer("my-app");
const meta: AgentMeta = {
  conversationId: "conv_123",
  agentId: "support-agent",
  agentName: "Support",
};

const agent = new Agent({
  streamFn: streamSimple,
  initialState: {
    model: getBuiltinModel("anthropic", "claude-sonnet-4-6"),
    systemPrompt: "You are a helpful support agent.",
  },
});

// One chat span per LLM call
agent.streamFunction = instrumentStream(agent.streamFunction, { tracer, meta });

// One execute_tool span per tool call
const tools = instrumentAgent(agent, { tracer, meta });

await agent.prompt("Help me understand my latest invoice.");

// Later, on shutdown:
tools.stop();
```

### Adding caller-specific attributes

Use the `extraAttributes` hook to layer non-semconv attributes on every
chat span (tenant labels, correlation IDs, feature flags):

```ts
agent.streamFunction = instrumentStream(agent.streamFunction, {
  tracer,
  meta,
  extraAttributes: (model, ctx) => ({
    "introspection.byok": !process.env.PROXY_KEY,
    "tenant.id": meta.conversationId,
  }),
});
```

### Parenting spans under a turn span

If you wrap an entire user turn in your own span, pass
`getParentContext` so each chat / tool span lands under it:

```ts
const turnSpan = tracer.startSpan(`turn ${meta.agentName}`);
const turnContext = trace.setSpan(context.active(), turnSpan);

agent.streamFunction = instrumentStream(agent.streamFunction, {
  tracer,
  meta,
  getParentContext: () => turnContext,
});
```

## What gets emitted

For each LLM call (`chat ${model}` span):

- `gen_ai.conversation.id`, `gen_ai.agent.id`, `gen_ai.agent.name`
- `gen_ai.operation.name = "chat"`
- `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`
- `gen_ai.request.stream = true`
- `gen_ai.system_instructions`, `gen_ai.tool.definitions`
- `gen_ai.input.messages`, `gen_ai.output.messages`
- `gen_ai.response.id`, `gen_ai.response.finish_reasons`
- `gen_ai.response.time_to_first_chunk`
- `gen_ai.conversation.compacted` when compacted history was sent
- `introspection.context_edit.*` when Pi `context_edit` entries shaped the
  request (`instrumentSession` only): `count`, `omitted` and `replaced` for
  the edits appended since the previous chat span, `active` for the entries
  with an edit in effect, and `touches_last_output` when a new edit targets
  the previous call's output or a later entry. Each new edit is also an
  `introspection.context_edit` span event with its `target_id`,
  `target_role`, `target_tool_name` (tool results), `kind` (`omit` |
  `replace`), `chars_before` and `chars_after`. The edited text itself is
  only ever in `gen_ai.input.messages`.
- `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`
- `gen_ai.usage.reasoning.output_tokens` when reported
- `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens` (when > 0)
- `gen_ai.cost.usd` (when reported)
- `introspection.termination_reason = "cancelled" | "awaiting_user"` for requested aborts

Requested aborts are not recorded as errors. A user/runtime cancellation or an
interrupt pause ends the span with `gen_ai.response.finish_reasons = ["aborted"]`
and `introspection.termination_reason`, but without `setStatus(ERROR)` or a
synthetic exception. Unclaimed aborts and provider/model failures are still
recorded as errors with a standard exception span event.

For each decision model call (`decide ${model}` span), from any provider:

- the same identity, provider, model, usage and cost attributes as a chat call,
  with `gen_ai.operation.name = "decide"`
- `introspection.decision.questions`: every question the call asked, by name,
  with its `type`, `instructions` and `criteria`
- `introspection.decision.answers`: every answer, by the same names, with its
  probabilities or confidence
- `introspection.usage.missing = true` when the provider reported no usage

A call made by a tool nests under that tool's span. The state the questions are
asked about is not recorded.

For each tool call (`execute_tool ${tool_name}` span):

- `gen_ai.conversation.id`, `gen_ai.agent.id`, `gen_ai.agent.name`
- `gen_ai.operation.name = "execute_tool"`
- `gen_ai.tool.name`, `gen_ai.tool.type`, `gen_ai.tool.call.id`
- `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`
- Tool results are retained for both successful and failed executions so the
  conversation can be reconstructed losslessly. Tool errors are recorded with
  `setStatus(ERROR)`. Tool calls cut short by a
  requested abort are marked with `introspection.termination_reason =
"cancelled"` and are not marked as errors.

## Restoring a session from telemetry

`restoreSession` rebuilds a pi-coding-agent session from its recorded spans so
the next request repeats the provider request prefix byte for byte: a restore
inside the provider's prompt-cache lifetime reads the whole previous prompt
from cache, and writes only the new turn.

```ts
import { restoreSession } from "@introspection-sdk/introspection-pi";

// A fresh session, created as the original was and under its session id
// (SessionManager.inMemory(cwd, { id })): OpenAI's prompt_cache_key and
// OpenRouter's session affinity are derived from it.
await restoreSession(
  session,
  [...lastChat.inputMessages, ...lastChat.outputMessages],
  {
    // Each chat span's input-message count and tool names since the latest compaction.
    toolLoadouts,
    // Pin a clock that dated prompt sections read to the conversation's start.
    aroundHead: (build) => withClockAt(conversationStartedAt, build),
  },
);
```

Telemetry does not carry the system message Pi opens its transcript with (the
prompt as named sections, and the tool loadout), so the restore rebuilds it
as Pi's first run does: `before_agent_start` handlers, then the loadout. With
`toolLoadouts` it declares the first request's tools and adds later ones where
the live session added them. The prompt is rebuilt from the session's current
configuration, so a prompt changed since the original run misses the cache
from the system prompt on; that is accepted.

The restore calls `AgentSession` internals that mirror Pi's run start and
throws naming any that a Pi release renamed.

## Rendering a Pi run offline

A Pi run that was not instrumented leaves only Pi's session file.
`pi-session-spans` renders that file as one JSON document listing the same
GenAI spans the platform's conversation export returns (the export itself is
JSON lines, one span per line), using the same attribute builders as the live
instrumentation:

```bash
pi-session-spans ~/.pi/agent/sessions/<session>.jsonl my-conversation > spans.json
```

The same is available in code as `piSessionToSpans`. Each request's input
applies the `context_edit` entries appended before it, as Pi did, and its span
carries the same `introspection.context_edit.*` attributes and events.

## Content scrubbing

gen_ai spans carry full conversation content. Hosts that export one span
stream to two backends with different data policies — whole spans to a
conversation store, structure-only to infrastructure observability — wrap
the second backend's exporter:

```ts
import { GenAiContentScrubbingExporter } from "@introspection-sdk/introspection-pi";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";

new BatchSpanProcessor(
  new GenAiContentScrubbingExporter(new OTLPTraceExporter()),
);
```

The wrapper strips the content-bearing attributes (input/output messages,
system instructions, tool definitions/arguments/results, and the
`gen_ai_encrypted.*` mirror) while keeping the structural signal
(operation, provider, model, usage, timing, tool names). Scrubbing is
decided per attribute on every span — content keys only exist on gen_ai
spans, so no scope configuration is needed and none can fail open — and
the original span object is never mutated, so a second processor on the
same stream still sees it whole. `isGenAiContentAttribute(key)` exposes
the predicate for hosts that scrub in their own pipeline.

## License

Apache-2.0
