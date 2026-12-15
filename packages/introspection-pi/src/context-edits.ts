/**
 * Telemetry for Pi `context_edit` session entries: append-only edits that
 * omit (`replacement: null`) or replace the content of an earlier entry in
 * what the model is sent. The chat span's `gen_ai.input.messages` already
 * carries the edited context; these record that edits happened, never the
 * text of either side.
 */

import type { Attributes } from "@opentelemetry/api";

export const CONTEXT_EDIT_EVENT = "introspection.context_edit";

export const ContextEditAttr = {
  COUNT: "introspection.context_edit.count",
  OMITTED: "introspection.context_edit.omitted",
  REPLACED: "introspection.context_edit.replaced",
  ACTIVE: "introspection.context_edit.active",
  TOUCHES_LAST_OUTPUT: "introspection.context_edit.touches_last_output",
  TARGET_ID: "introspection.context_edit.target_id",
  TARGET_ROLE: "introspection.context_edit.target_role",
  TARGET_TOOL_NAME: "introspection.context_edit.target_tool_name",
  KIND: "introspection.context_edit.kind",
  CHARS_BEFORE: "introspection.context_edit.chars_before",
  CHARS_AFTER: "introspection.context_edit.chars_after",
} as const;

/** The structural slice of a Pi session entry these readers use. */
export interface EditableEntry {
  type?: string;
  id?: string;
  timestamp?: string;
  targetId?: string;
  replacement?: { content?: unknown } | null;
  message?: { role?: string; content?: unknown; toolName?: string };
  content?: unknown;
}

export interface ContextEditEvent {
  name: typeof CONTEXT_EDIT_EVENT;
  /** The edit entry's own timestamp, when it has one. */
  time?: Date;
  attributes: Attributes;
}

/** What one chat span records about the context edits it was sent under. */
export interface ContextEditTelemetry {
  attributes: Attributes;
  events: ContextEditEvent[];
}

export function isContextEdit(entry: EditableEntry): boolean {
  return entry.type === "context_edit" && typeof entry.targetId === "string";
}

/** The latest edit per target among `entries`, in order: what Pi applies. */
export function latestEdits(
  entries: readonly EditableEntry[],
): Map<string, EditableEntry> {
  const edits = new Map<string, EditableEntry>();
  for (const entry of entries) {
    if (isContextEdit(entry)) edits.set(entry.targetId!, entry);
  }
  return edits;
}

/** Characters of message content: text, reasoning and tool-call arguments. */
function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content as Record<string, unknown>[]) {
    if (typeof part.text === "string") chars += part.text.length;
    else if (typeof part.thinking === "string") chars += part.thinking.length;
    else if (part.type === "toolCall") {
      chars += JSON.stringify(part.arguments ?? {}).length;
    }
  }
  return chars;
}

function targetAttributes(target: EditableEntry | undefined): Attributes {
  if (!target) return {};
  if (target.message) {
    return {
      ...(target.message.role
        ? { [ContextEditAttr.TARGET_ROLE]: target.message.role }
        : {}),
      ...(target.message.role === "toolResult" && target.message.toolName
        ? { [ContextEditAttr.TARGET_TOOL_NAME]: target.message.toolName }
        : {}),
      [ContextEditAttr.CHARS_BEFORE]: contentChars(target.message.content),
    };
  }
  return {
    ...(target.type ? { [ContextEditAttr.TARGET_ROLE]: target.type } : {}),
    [ContextEditAttr.CHARS_BEFORE]: contentChars(target.content),
  };
}

function editEvent(
  edit: EditableEntry,
  target: EditableEntry | undefined,
): ContextEditEvent {
  const time = edit.timestamp ? new Date(edit.timestamp) : undefined;
  return {
    name: CONTEXT_EDIT_EVENT,
    ...(time && !Number.isNaN(time.getTime()) ? { time } : {}),
    attributes: {
      [ContextEditAttr.TARGET_ID]: edit.targetId!,
      [ContextEditAttr.KIND]: edit.replacement ? "replace" : "omit",
      ...targetAttributes(target),
      [ContextEditAttr.CHARS_AFTER]: edit.replacement
        ? contentChars(edit.replacement.content)
        : 0,
    },
  };
}

export interface ContextEditInput {
  /** The entries the request was built from, oldest first (the branch). */
  branch: readonly EditableEntry[];
  /** Edits appended since the previous chat span, oldest first. */
  newEdits: readonly EditableEntry[];
  /**
   * Index in `branch` of the previous chat call's output entry; an edit to
   * it or a later entry changes what follows the last assistant message.
   */
  outputIndex: number;
  lookup: (id: string) => EditableEntry | undefined;
}

/** The attributes and events of one chat span. */
export function contextEditTelemetry({
  branch,
  newEdits,
  outputIndex,
  lookup,
}: ContextEditInput): ContextEditTelemetry {
  const attributes: Attributes = {};
  const active = latestEdits(branch).size;
  if (active > 0) attributes[ContextEditAttr.ACTIVE] = active;
  if (newEdits.length === 0) return { attributes, events: [] };

  const omitted = newEdits.filter((edit) => !edit.replacement).length;
  const touches = newEdits.some((edit) => {
    const index = branch.findIndex((entry) => entry.id === edit.targetId);
    return index >= 0 && index >= outputIndex;
  });
  Object.assign(attributes, {
    [ContextEditAttr.COUNT]: newEdits.length,
    [ContextEditAttr.OMITTED]: omitted,
    [ContextEditAttr.REPLACED]: newEdits.length - omitted,
    [ContextEditAttr.TOUCHES_LAST_OUTPUT]: touches,
  });
  return {
    attributes,
    events: newEdits.map((edit) => editEvent(edit, lookup(edit.targetId!))),
  };
}

function isAssistant(entry: EditableEntry): boolean {
  return entry.type === "message" && entry.message?.role === "assistant";
}

function lastAssistantIndex(branch: readonly EditableEntry[]): number {
  for (let i = branch.length - 1; i >= 0; i--) {
    if (isAssistant(branch[i]!)) return i;
  }
  return -1;
}

/** The session-manager slice the live reader uses; `getBranch` / `getEntry` when present. */
export interface ContextEditSessionManager {
  getEntries(): readonly unknown[];
  getBranch?(): readonly unknown[];
  getEntry?(id: string): unknown;
}

/**
 * A stateful reader for one instrumented session, called once per chat span.
 * Edits already in the session when it is created count as reported.
 *
 * The previous call's output is located from the branch position at the
 * previous span: the first assistant message appended after it. Pi appends
 * that output before the next request is built, so it is found; when it is
 * not (nothing persisted, or the branch moved), the bound falls back to just
 * past the previous position, or to the branch's last assistant message.
 */
export function contextEditReader(
  sessionManager: ContextEditSessionManager,
): () => ContextEditTelemetry {
  const seen = new Set<string>();
  for (const entry of sessionManager.getEntries() as EditableEntry[]) {
    if (isContextEdit(entry) && entry.id) seen.add(entry.id);
  }
  let previousLeafId: string | undefined;

  return () => {
    const branch = (sessionManager.getBranch?.() ??
      sessionManager.getEntries()) as readonly EditableEntry[];
    const newEdits = branch.filter(
      (entry) => isContextEdit(entry) && !seen.has(entry.id ?? ""),
    );
    for (const edit of newEdits) if (edit.id) seen.add(edit.id);

    const previous = branch.findIndex(
      (entry) => entry.id !== undefined && entry.id === previousLeafId,
    );
    let outputIndex = lastAssistantIndex(branch);
    if (previous >= 0) {
      const first = branch.findIndex(
        (entry, i) => i > previous && isAssistant(entry),
      );
      outputIndex = first >= 0 ? first : previous + 1;
    } else if (outputIndex < 0) {
      outputIndex = branch.length;
    }
    previousLeafId = branch.at(-1)?.id;

    const byId = new Map(branch.map((entry) => [entry.id, entry]));
    return contextEditTelemetry({
      branch,
      newEdits,
      outputIndex,
      lookup: (id) =>
        byId.get(id) ?? (sessionManager.getEntry?.(id) as EditableEntry),
    });
  };
}
