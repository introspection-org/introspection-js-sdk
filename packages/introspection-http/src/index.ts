/**
 * `@introspection-sdk/http` — the isomorphic HTTP core shared by the
 * Introspection browser and Node SDKs.
 *
 * Strictly fetch + AG-UI stream parsing: no Node built-ins, no OpenTelemetry,
 * nothing that can't be bundled into a browser. The only thing each SDK supplies on
 * top is a {@link Transport} (bearer header vs session cookie) — see
 * {@link BaseHttpClient}.
 */

export { stripTrailingSlash, joinUrl, buildQuery } from "./url.js";
export { toApiError } from "./errors.js";
export { parseAgUiEvents } from "./agui-stream.js";
export { streamResumable } from "./resumable.js";
export {
  TranscriptAccumulator,
  foldAgui,
  foldSpans,
  mergeTranscripts,
  type TranscriptAccumulatorOptions,
} from "./transcript.js";
export type { StreamOptions } from "./resumable.js";
export { EventType } from "@ag-ui/core";
export type { AGUIEvent, BaseEvent } from "@ag-ui/core";
export {
  Paginator,
  cursorPaginate,
  paginateGet,
  type PageSource,
} from "./pagination.js";
export {
  BaseHttpClient,
  type BaseHttpConfig,
  type Transport,
} from "./client.js";
export type { RequestOptions, ResourceHttpClient } from "./resources/types.js";
export { STRICT_SCHEMA_ENV, type SchemaKey } from "./strict/schema-key.js";
export { encodeMetadataFilter } from "./resources/metadata-filter.js";
export {
  MAX_COMMAND_WAIT_SECONDS,
  RunHandle,
  TaskCommandsApi,
  TaskCommandsClient,
  TaskRunsApi,
  TaskRunsClient,
  TasksApi,
  TasksClient,
} from "./resources/tasks.js";
export type { StartParams, TaskBodyMapper } from "./resources/tasks.js";
export {
  FileVersionsApi,
  FileVersionsClient,
  FilesApi,
  FilesClient,
} from "./resources/files.js";
export type {
  FileCreateUploadBody,
  FileUploadBody,
} from "./resources/files.js";
export {
  ConversationItemsApi,
  ConversationItemsClient,
  ConversationsApi,
  ConversationsClient,
} from "./resources/conversations.js";
export type {
  ConversationExportFormat,
  ConversationExportResult,
} from "./resources/conversations.js";
export { EventsApi, EventsClient } from "./resources/events.js";
export type { EventArrowParams } from "./resources/events.js";
export { MetricsApi, MetricsClient } from "./resources/metrics.js";
export {
  ARROW_STREAM_MEDIA_TYPE,
  ArrowPages,
  TRAJECTORY_MEDIA_TYPE,
  arrowRead,
  fetchArrowPage,
  listRead,
  loadArrow,
  serializeReadParams,
} from "./resources/reads.js";
export type { ListReadParams } from "./resources/reads.js";
export { SharesApi, SharesClient } from "./resources/shares.js";
export { BrowsersApi, BrowsersClient } from "./resources/browsers.js";
export {
  ApprovalsApi,
  ApprovalsClient,
  MissionsApi,
  MissionsClient,
} from "./resources/aauth.js";
export { CollectionClient } from "./resources/collection.js";
export { ImagesApi, ImagesClient } from "./resources/images.js";
export {
  repositoryContents,
  type RepositoryContentsApi,
} from "./resources/repository-contents.js";
export { RoutinesApi, RoutinesClient } from "./resources/routines.js";
export {
  IssueCommentsApi,
  IssueCommentsClient,
  IssuesApi,
  IssuesClient,
} from "./resources/issues.js";
export {
  RuntimeHandle,
  RuntimesApi,
  RuntimesClient,
  attachRuntimes,
  toRunRequestBody,
} from "./resources/runtimes.js";
export type {
  RuntimeHandleFactory,
  RuntimeRunRequestBody,
  RuntimeRunnerFactory,
  RuntimeRunnerSource,
} from "./resources/runtimes.js";
