/**
 * Attribute-record builders for chat / execute_tool spans.
 *
 * Builds plain `Attributes` records rather than mutating spans so callers
 * can inspect, log, and merge with their own attributes (`extraAttributes`
 * hook, environment-derived tenant labels, etc.).
 */

import type { Attributes } from "@opentelemetry/api";
import * as piAi from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  Message,
  Model,
  SimpleStreamOptions,
  Tool,
} from "@earendil-works/pi-ai";
import {
  GenAi,
  McpAttr,
  type McpServerBinding,
  type ToolDefinition,
} from "@introspection-sdk/types";
import {
  assistantToOutputMessages,
  messagesToInputMessages,
  semconvFinishReason,
  systemPromptToInstructions,
  type ConvertOptions,
} from "./convert.js";

/**
 * `server.address` / `server.port` derived from the model's base URL.
 * Returns an empty record when the URL cannot be parsed.
 */
export function serverAttributes(baseUrl: string | undefined): Attributes {
  if (!baseUrl) return {};
  try {
    const url = new URL(baseUrl);
    const port = url.port
      ? Number(url.port)
      : url.protocol === "http:"
        ? 80
        : 443;
    return { "server.address": url.hostname, "server.port": port };
  } catch {
    return {};
  }
}

/** Metadata that the consumer attaches to every chat / tool span. */
export interface AgentMeta {
  conversationId: string;
  agentId: string;
  agentName: string;
}

interface ChatRequestAttributeOptions extends ConvertOptions {
  streamOptions?: Pick<
    SimpleStreamOptions,
    "temperature" | "maxTokens" | "reasoning"
  >;
}

/**
 * The request context a stream function receives. Pi < 0.86 passes a
 * `Context` carrying `systemPrompt` / `tools`; Pi >= 0.86 passes a
 * `TranscriptContext` whose `role: "system"` messages carry both.
 */
export interface ChatRequestContext {
  messages: readonly Message[];
  systemPrompt?: string;
  tools?: readonly Tool[];
}

// Namespace access, not named imports: the transcript helpers only exist in
// Pi >= 0.86, and a named import would fail to link against an older peer.
const transcriptHelpers: Partial<
  Pick<typeof piAi, "getCurrentSystemPrompt" | "getCurrentTools">
> = piAi;

function requestSystemPrompt(context: ChatRequestContext): string | undefined {
  if (context.systemPrompt) return context.systemPrompt;
  if (!context.messages.some((message) => message.role === "system")) {
    return undefined;
  }
  return transcriptHelpers.getCurrentSystemPrompt?.(context.messages);
}

function requestTools(
  context: ChatRequestContext,
): readonly Tool[] | undefined {
  if (context.tools) return context.tools;
  if (!context.messages.some((message) => message.role === "system")) {
    return undefined;
  }
  return transcriptHelpers.getCurrentTools?.(context.messages);
}

/** Attributes set on a chat span at request time, before the model has streamed. */
export function chatRequestAttributes(
  model: Pick<Model<string>, "provider" | "id"> & { baseUrl?: string },
  context: ChatRequestContext,
  meta: AgentMeta,
  options?: ChatRequestAttributeOptions,
): Attributes {
  const attributes: Attributes = {
    [GenAi.CONVERSATION_ID]: meta.conversationId,
    [GenAi.AGENT_ID]: meta.agentId,
    [GenAi.AGENT_NAME]: meta.agentName,
    [GenAi.OPERATION_NAME]: "chat",
    [GenAi.PROVIDER_NAME]: model.provider,
    [GenAi.REQUEST_MODEL]: model.id,
    "gen_ai.request.stream": true,
    ...serverAttributes(model.baseUrl),
  };

  const systemPrompt = requestSystemPrompt(context);
  if (systemPrompt) {
    attributes[GenAi.SYSTEM_INSTRUCTIONS] = JSON.stringify(
      systemPromptToInstructions(systemPrompt),
    );
  }

  const toolDefinitions = serializeToolDefinitions(requestTools(context));
  if (toolDefinitions) {
    attributes[GenAi.TOOL_DEFINITIONS] = toolDefinitions;
  }

  const inputMessages = messagesToInputMessages(context.messages, options);
  // Conversation consumers reconstruct durable history from these messages.
  // Never drop the attribute because the transcript exceeds a telemetry-size
  // heuristic; downstream storage already owns its payload limits.
  attributes[GenAi.INPUT_MESSAGES] = JSON.stringify(inputMessages);
  if (
    inputMessages.some((message) =>
      message.parts.some((part) => part.type === "compaction"),
    )
  ) {
    attributes["gen_ai.conversation.compacted"] = true;
  }
  if (typeof options?.streamOptions?.temperature === "number") {
    attributes["gen_ai.request.temperature"] =
      options.streamOptions.temperature;
  }
  if (typeof options?.streamOptions?.maxTokens === "number") {
    attributes["gen_ai.request.max_tokens"] = options.streamOptions.maxTokens;
  }
  if (typeof options?.streamOptions?.reasoning === "string") {
    attributes["gen_ai.request.reasoning.level"] =
      options.streamOptions.reasoning;
  }

  return attributes;
}

/**
 * Attributes set on a chat span when the assistant message has settled.
 *
 * Cache usage fields are only set when > 0, matching the OTel semconv
 * convention that an absent attribute means "not reported by provider".
 */
export function chatResponseAttributes(message: AssistantMessage): Attributes {
  const attributes: Attributes = {
    [GenAi.RESPONSE_FINISH_REASONS]: [semconvFinishReason(message.stopReason)],
    // Anthropic reports uncached, cache-read, and cache-creation input
    // separately. Semconv defines both cache attributes as subsets of the
    // total input token count.
    [GenAi.USAGE_INPUT_TOKENS]:
      message.usage.input + message.usage.cacheRead + message.usage.cacheWrite,
    [GenAi.USAGE_OUTPUT_TOKENS]: message.usage.output,
  };

  attributes[GenAi.OUTPUT_MESSAGES] = JSON.stringify(
    assistantToOutputMessages(message),
  );

  if (message.usage.cacheRead > 0) {
    attributes[GenAi.USAGE_CACHE_READ_INPUT_TOKENS] = message.usage.cacheRead;
  }
  if (message.usage.cacheWrite > 0) {
    attributes[GenAi.USAGE_CACHE_CREATION_INPUT_TOKENS] =
      message.usage.cacheWrite;
  }
  const cacheWrite1h = message.usage.cacheWrite1h;
  if (typeof cacheWrite1h === "number" && cacheWrite1h > 0) {
    attributes[GenAi.USAGE_CACHE_CREATION_1H_INPUT_TOKENS] = cacheWrite1h;
  }
  if (message.usage.cost?.total) {
    attributes[GenAi.COST_USD] = message.usage.cost.total;
  }
  const reasoningTokens = message.usage.reasoning;
  if (typeof reasoningTokens === "number" && reasoningTokens > 0) {
    attributes[GenAi.USAGE_REASONING_TOKENS] = reasoningTokens;
  }
  if (message.responseId) {
    attributes[GenAi.RESPONSE_ID] = message.responseId;
  }
  // A fallback that answered in place of the requested model names itself in
  // `responseModel`; `model` keeps the requested one.
  const responseModel = message.responseModel ?? message.model;
  if (responseModel) {
    attributes[GenAi.RESPONSE_MODEL] = responseModel;
  }

  return attributes;
}

/** The MCP server a tool is served by, as the host that registered the tool knows it. */
export interface McpToolOrigin {
  /** The server id the Recipe declares. */
  serverId: string;
  /** The tool's name in the server's contract, not the client-prefixed tool name. */
  toolName: string;
  binding?: McpServerBinding;
}

/** The `mcp.*` attributes for a tool an MCP server serves; empty for any other tool. */
export function mcpToolAttributes(
  origin: McpToolOrigin | undefined,
): Attributes {
  if (!origin) return {};
  const attributes: Attributes = {
    [McpAttr.SERVER_ID]: origin.serverId,
    [McpAttr.TOOL_NAME]: origin.toolName,
  };
  if (origin.binding) attributes[McpAttr.SERVER_BINDING] = origin.binding;
  return attributes;
}

/** Common attributes for an execute_tool span (set at start). */
export function executeToolAttributes(
  toolName: string,
  toolCallId: string,
  args: unknown,
  meta: AgentMeta,
  description?: string,
  mcp?: McpToolOrigin,
): Attributes {
  const attributes: Attributes = {
    [GenAi.CONVERSATION_ID]: meta.conversationId,
    [GenAi.AGENT_ID]: meta.agentId,
    [GenAi.AGENT_NAME]: meta.agentName,
    [GenAi.OPERATION_NAME]: "execute_tool",
    [GenAi.TOOL_NAME]: toolName,
    [GenAi.TOOL_TYPE]: "function",
    [GenAi.TOOL_CALL_ID]: toolCallId,
    ...mcpToolAttributes(mcp),
  };
  if (description) {
    attributes[GenAi.TOOL_DESCRIPTION] = description;
  }
  if (args !== undefined) {
    attributes[GenAi.TOOL_CALL_ARGUMENTS] = stringify(args);
  }
  return attributes;
}

/**
 * Attributes for an `invoke_agent` span (set at start).
 *
 * Per the semconv agent-span table for in-process invocation, model and
 * provider are intentionally NOT recorded: pi agents can switch models
 * mid-run, and the spec says `gen_ai.request.model` SHOULD NOT be
 * populated for agents that support dynamic model selection.
 */
export function invokeAgentAttributes(meta: AgentMeta): Attributes {
  return {
    [GenAi.CONVERSATION_ID]: meta.conversationId,
    [GenAi.AGENT_ID]: meta.agentId,
    [GenAi.AGENT_NAME]: meta.agentName,
    [GenAi.OPERATION_NAME]: "invoke_agent",
  };
}

/** Result attribute for an execute_tool span (set at end). */
export function executeToolResultAttribute(result: unknown): Attributes {
  if (result === undefined) return {};
  return { [GenAi.TOOL_CALL_RESULT]: stringify(result) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────────────────────

function serializeToolDefinitions(
  tools: readonly Tool[] | undefined,
): string | undefined {
  if (!tools || tools.length === 0) return undefined;

  const detailed: ToolDefinition[] = tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

  return JSON.stringify(detailed);
}

function stringify(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}
