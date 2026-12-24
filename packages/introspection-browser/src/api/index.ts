/**
 * Introspection Browser API surface — `@introspection-sdk/introspection-browser/api`.
 *
 * A cookie-authenticated client for creating and streaming Introspection
 * tasks directly from a single-page app, with no API key in the browser.
 * Separate from the package's default telemetry export so apps only pull
 * in what they use.
 *
 * The browser talks only to the Data Plane. Resolving a runtime by slug
 * (a Control Plane call) stays on your backend, which hands the browser a
 * short-lived access token plus the resolved `runtime_id`.
 *
 * @example
 * ```typescript
 * import { IntrospectionApiClient } from "@introspection-sdk/introspection-browser/api";
 *
 * // Your backend returns { token, runtimeId, dpUrl } — it mints the access
 * // token, resolves the runtime id, and surfaces the DP URL (e.g. from the
 * // your backend's token-mint response), so the browser never calls the CP.
 * const { token, runtimeId, dpUrl } = await fetch(
 *   "/api/introspection/session",
 * ).then((r) => r.json());
 *
 * const client = new IntrospectionApiClient({
 *   dpUrl,
 *   getToken: () => token,
 * });
 *
 * await client.connect(); // -> intro_dp_<lane>_<project> session cookie
 * const run = await client.tasks.start({
 *   prompt: "Summarize my latest order",
 *   runtime_id: runtimeId,
 * });
 * for await (const ev of run.stream()) console.log(ev.type);
 * ```
 */

export { liveViewSocket, mountLiveView } from "./live-view.js";
export type {
  LiveViewConnection,
  MountedLiveView,
  MountLiveViewOptions,
} from "./live-view.js";
export type {
  ShowTaskBrowserOptions,
  TaskBrowserView,
} from "./task-browser.js";
export type { LiveViewInput, LiveViewOutput } from "@introspection-sdk/types";
export {
  IntrospectionApiClient,
  type IntrospectionApiClientOptions,
} from "./client.js";
export {
  TasksClient,
  TaskRunsClient,
  RunHandle,
  type CreateTaskParams,
  type StartTaskParams,
} from "./tasks.js";
export {
  RoutinesClient,
  ConversationItemsClient,
  ConversationsClient,
  FileVersionsClient,
  FilesClient,
  ImagesClient,
  IssuesClient,
  SharesClient,
  type ConversationExportFormat,
  type RepositoryContentsApi,
  type ConversationExportResult,
  type FileCreateUploadBody,
  type FileUploadBody,
} from "@introspection-sdk/http";
export {
  BrowserHttpClient,
  ENVIRONMENT_HEADER,
  LANE_QUERY_PARAM,
  PROJECT_ID_QUERY_PARAM,
  type BrowserHttpConfig,
} from "./http.js";
export {
  Paginator,
  cursorPaginate,
  type PageSource,
} from "@introspection-sdk/http";
export {
  TranscriptAccumulator,
  foldAgui,
  foldSpans,
  mergeTranscripts,
} from "@introspection-sdk/http";
export { EventType } from "@introspection-sdk/types";
export {
  genAiConversationId,
  genAiInputMessages,
  genAiOutputMessages,
  isKnownRoutineTrigger,
  isKnownIssueAttachment,
  issueEtag,
} from "@introspection-sdk/types";

// Re-exported wire types for convenience.
// jscpd:ignore-start -- re-export list of wire type names
export type {
  AGUIEvent,
  BaseEvent,
  Environment,
  Interrupt,
  Message,
  ResumeEntry,
  RunAgentInput,
  Task,
  TaskRun,
  TaskStatus,
  TaskRunKind,
  TaskCreateResponse,
  TaskListParams,
  TaskUpdateParams,
  TaskRunCreateParams,
  TaskRunResumeParams,
  TaskFileRef,
  TaskCancelResponse,
  TaskCancelOptions,
  RunIdentityInput,
  Paginated,
  File,
  FileType,
  FileListParams,
  FileUpdateParams,
  FileCreateTextParams,
  ListParams,
  GenAiSpan,
  GenAiSpanList,
  Conversation,
  ConversationAgent,
  ConversationUsage,
  ConversationCost,
  ConversationMetrics,
  ConversationRuntime,
  ConversationExperiment,
  ConversationRecipe,
  ConversationOwner,
  SpanAttributes,
  ConversationSortField,
  ConversationListParams,
  ConversationItemListParams,
  ConversationContains,
  ConversationItemInclude,
  ResourceShare,
  ShareResourceType,
  ShareCreateParams,
  ShareListParams,
  ShareUpdateParams,
  Routine,
  RoutineCreateParams,
  RoutineListParams,
  RoutineTriggerBody,
  RoutineTriggerParams,
  RoutineTriggerResponse,
  RoutineTriggerResult,
  RoutineTrigger,
  RoutineTriggerSpec,
  KnownRoutineTrigger,
  KnownRoutineTriggerType,
  RoutineScheduleTrigger,
  RoutineSlackTrigger,
  RoutineGithubTrigger,
  RoutineLinearTrigger,
  RoutineWebhookTrigger,
  RoutineUnknownTrigger,
  RoutineMetadata,
  RoutineTriggerEventRef,
  RoutineRunSource,
  RoutineTaskMetadata,
  EnqueuedConversation,
  RoutineUpdateParams,
  Issue,
  IssueAttachment,
  IssueAttachmentCreate,
  IssueEventAttachment,
  IssueEventReference,
  IssueFile,
  IssueFileAttachment,
  IssueLink,
  IssueLinkAttachment,
  IssueSpanAttachment,
  IssueSpanReference,
  IssueUnknownAttachment,
  KnownIssueAttachment,
  KnownIssueAttachmentKind,
  IssueComment,
  IssueCommentCreateParams,
  IssueCreateParams,
  IssueGetParams,
  IssueInclude,
  IssueMember,
  IssueMemberRelation,
  IssueStoredInclude,
  IssueWriteOptions,
  IssueListParams,
  IssuePreconditionOptions,
  IssueUpdateParams,
} from "@introspection-sdk/types";
// jscpd:ignore-end
export {
  IntrospectionAPIError,
  AuthenticationError,
  InsufficientScopeError,
  NotFoundError,
  NetworkError,
  StreamIncompleteError,
  RunFailedError,
  RunnerExpiredError,
  SchemaDriftError,
} from "@introspection-sdk/types";
