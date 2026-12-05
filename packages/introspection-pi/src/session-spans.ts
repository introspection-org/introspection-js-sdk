/**
 * A Pi session file as a list of the GenAI spans
 * `/v1/conversations/{id}/export` returns, one per line, as JSON lines.
 *
 * A Pi run that is not instrumented (a Harbor trial launches the Pi CLI
 * directly) emits no model-call spans, so its conversation exists only as
 * Pi's session file. This renders that file in the platform's format with the
 * attribute builders the live instrumentation uses, so everything downstream
 * of the format (the ATIF projection in `introspection-sdk`) reads a local
 * run and a stored conversation alike.
 */

import type { Message, ToolCall } from "@earendil-works/pi-ai";
import {
  nestAttributes,
  type GenAiSpan,
  type GenAiSpanList,
} from "@introspection-sdk/types";

import {
  chatRequestAttributes,
  chatResponseAttributes,
  executeToolAttributes,
  executeToolResultAttribute,
} from "./attributes.js";
import { renderCompactionSummary } from "./convert.js";

/**
 * `customType` of the session entry an extension appends when it sends the
 * model a system prompt other than the one the transcript records.
 *
 * A `before_agent_start` handler that returns `systemPrompt` replaces the
 * prompt of the requests that follow, but Pi keeps its own structured system
 * messages in the transcript, so the session alone reads as if the model got
 * Pi's prompt. The entry's `data.text` is the prompt actually sent; the chat
 * spans after it carry that text as their system instructions.
 */
export const SENT_SYSTEM_PROMPT_ENTRY = "sent_system_prompt";

/**
 * One `chat` span per model call and one `execute_tool` span per result.
 *
 * Throws when `content` has no session header: any other JSON lines, such as
 * a `pi --mode json` event stream, would otherwise render as an empty list.
 */
export function piSessionToSpans(
  content: string,
  conversationId: string,
): GenAiSpanList {
  const meta = { conversationId, agentId: "root", agentName: "agent" };
  const spans: GenAiSpan[] = [];
  let clock = 0;
  const span = (
    name: string,
    message: Message,
    flat: Record<string, unknown>,
    status?: GenAiSpan["status"],
  ) => {
    // A span must not sort before the one it follows, whatever Pi stamped.
    clock = Math.max(clock + 1, message.timestamp);
    const time = new Date(clock).toISOString();
    spans.push({
      trace_id: conversationId,
      span_id: `span-${spans.length + 1}`,
      name,
      start_time: time,
      // The file holds one instant per message, so a span has no measurable
      // duration; it is still over, and a consumer must not read it as running.
      end_time: time,
      duration_ns: 0,
      ...(status ? { status } : {}),
      attributes: nestAttributes(flat),
    });
  };

  // Every message of the file, and the ones the model sees on its next call.
  // The two differ after a compaction.
  const messages: Message[] = [];
  let context: Message[] = [];
  // Entry id to the index of the first message at or after that entry.
  const messageIndex = new Map<string, number>();
  const compactionSummaries: string[] = [];
  const toolCalls = new Map<string, ToolCall>();
  // The prompt an extension sent in place of the transcript's, from the
  // latest `sent_system_prompt` entry.
  let sentSystemPrompt: string | undefined;
  let isSession = false;

  for (const line of content.split("\n")) {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    isSession ||= entry.type === "session";
    if (typeof entry.id === "string") {
      messageIndex.set(entry.id, messages.length);
    }

    if (
      entry.type === "custom" &&
      entry.customType === SENT_SYSTEM_PROMPT_ENTRY
    ) {
      const text = (entry.data as { text?: unknown } | undefined)?.text;
      sentSystemPrompt = typeof text === "string" && text ? text : undefined;
      continue;
    }
    if (entry.type === "compaction" && typeof entry.summary === "string") {
      // What Pi rebuilds: the compaction's own system message, its summary,
      // then the messages it kept, in place of the history it replaced.
      const kept = messages.slice(
        messageIndex.get(entry.firstKeptEntryId as string) ?? messages.length,
      );
      compactionSummaries.push(entry.summary);
      context = [
        ...(entry.systemMessage ? [entry.systemMessage as Message] : []),
        {
          role: "user",
          content: [
            { type: "text", text: renderCompactionSummary(entry.summary) },
          ],
          timestamp: Date.parse(entry.timestamp as string) || 0,
        },
        ...kept.filter((message) => message.role !== "system"),
      ];
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;

    const message = entry.message as Message;
    if (message.role === "toolResult") {
      span(
        `execute_tool ${message.toolName}`,
        message,
        {
          ...executeToolAttributes(
            message.toolName,
            message.toolCallId,
            toolCalls.get(message.toolCallId)?.arguments,
            meta,
          ),
          // The shape the live instrumentation records from Pi's tool result.
          ...executeToolResultAttribute({
            content: message.content,
            ...(message.details !== undefined
              ? { details: message.details }
              : {}),
          }),
        },
        { code: message.isError ? "Error" : "Ok" },
      );
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") toolCalls.set(part.id, part);
      }
      span(`chat ${message.model}`, message, {
        ...chatRequestAttributes(
          { provider: message.provider, id: message.model },
          {
            messages: context,
            ...(sentSystemPrompt ? { systemPrompt: sentSystemPrompt } : {}),
          },
          meta,
          { compactionSummaries },
        ),
        ...chatResponseAttributes(message),
      });
    }
    messages.push(message);
    context = [...context, message];
  }

  if (!isSession) throw new Error("not a Pi session file: no session header");
  return {
    object: "list",
    data: spans,
    first_id: spans[0]?.span_id ?? null,
    last_id: spans.at(-1)?.span_id ?? null,
    has_more: false,
    next: null,
  };
}
