import {
  RunnerExpiredError,
  type RunnerContext,
  type RunnerDeployment,
  type RunnerSpec,
  type RunRequest,
  type Uuid,
} from "@introspection-sdk/types";
import {
  ApprovalsApi,
  BrowsersApi,
  ConversationsApi,
  EventsApi,
  FilesApi,
  ImagesApi,
  IssuesApi,
  MetricsApi,
  MissionsApi,
  SharesApi,
  TasksApi,
  toRunRequestBody,
} from "@introspection-sdk/http";
import { HttpClient } from "./http.js";
import { RoutinesApi } from "./resources/routines.js";
import { AppConnectionsApi } from "./resources/connections.js";
import type { DataPlaneResources } from "./data-plane.js";
import type { IntrospectionClient } from "./client.js";

/**
 * Where this Runner came from, so `refresh()` can call CP again with the
 * same arguments to obtain a fresh `RunnerSpec` (manual escape hatch only;
 * not auto-scheduled).
 */
export type RunnerSource =
  | { kind: "runtime"; id: Uuid | string; options?: RunRequest }
  | { kind: "experiment"; id: Uuid; options?: RunRequest };

/**
 * Live handle to a Data Plane sandbox. Holds the bearer JWT, the DP
 * endpoint URL, and the runtime/experiment context, and exposes the
 * runner-bound Data Plane namespaces ({@link DataPlaneResources}: `tasks`,
 * `files`, `conversations`, `events`, `metrics`, `shares`, `approvals`,
 * `missions`, `routines`, `issues`, `images` and `connections`), which send the runner's bearer and use its
 * runtime context.
 *
 * A runner a member opens for themself carries `routines:read` and
 * `routines:write`, so `runner.routines` acts as that member.
 *
 * In v1 of the agent-session-based design, token refresh is handled
 * server-side by the DP materializer attached to the agent session — the
 * SDK does NOT auto-refresh and does NOT install a 401 safety-net. The
 * `refresh()` method is kept as a manual escape hatch that re-calls the
 * CP `/run` route to mint a brand-new spec.
 */
export class Runner implements DataPlaneResources {
  private spec: RunnerSpec;
  private http: HttpClient;
  private closed = false;

  // Public API surfaces.
  // jscpd:ignore-start -- field declarations of the resource namespaces
  readonly tasks: TasksApi;
  readonly files: FilesApi;
  readonly conversations: ConversationsApi;
  readonly events: EventsApi;
  readonly metrics: MetricsApi;
  readonly shares: SharesApi;
  readonly approvals: ApprovalsApi;
  readonly missions: MissionsApi;
  /** CRUD on `/v1/routines` plus `trigger(id)`, on the runner's token. */
  readonly routines: RoutinesApi;
  /** CRUD on `/v1/issues`, on the runner's token. */
  readonly issues: IssuesApi;
  /** `/v1/images`, on the runner's token. */
  readonly images: ImagesApi;
  /**
   * CRUD on `/v1/connections`. `create` defaults `runtime` to this runner's
   * runtime group.
   */
  readonly connections: AppConnectionsApi;
  // jscpd:ignore-end
  readonly browsers: BrowsersApi;

  constructor(
    private readonly client: IntrospectionClient,
    private readonly source: RunnerSource,
    spec: RunnerSpec,
  ) {
    this.spec = spec;
    this.http = this.buildHttp();
    // jscpd:ignore-start — one line per resource, alike only in shape.
    this.tasks = new TasksApi(this.guardedHttp());
    this.files = new FilesApi(this.guardedHttp());
    this.conversations = new ConversationsApi(this.guardedHttp());
    this.events = new EventsApi(this.guardedHttp());
    this.metrics = new MetricsApi(this.guardedHttp());
    this.shares = new SharesApi(this.guardedHttp());
    this.approvals = new ApprovalsApi(this.guardedHttp());
    this.missions = new MissionsApi(this.guardedHttp());
    this.routines = new RoutinesApi(this.guardedHttp());
    this.issues = new IssuesApi(this.guardedHttp());
    this.images = new ImagesApi(this.guardedHttp());
    this.connections = new AppConnectionsApi(
      this.guardedHttp(),
      () => this.spec.runtime_context?.runtime_group_id,
    );
    // jscpd:ignore-end
    this.browsers = new BrowsersApi(this.guardedHttp());
  }

  // --- public accessors ---

  /** DP REST base URL the runner is bound to. */
  get dpEndpoint(): string {
    return this.spec.deployment.endpoint;
  }

  /** Routing target — DP endpoint / slug / region. */
  get deployment(): Readonly<RunnerDeployment> {
    return Object.freeze({ ...this.spec.deployment });
  }

  /** Session lifetime (ISO-8601 string). */
  get expires_at(): string {
    return this.spec.expires_at;
  }

  /** Session ID assigned by CP. */
  get session_id(): string {
    return this.spec.session_id;
  }

  /** Resolved runtime / arm / recipe / identity / caller context. */
  get context(): Readonly<RunnerContext> {
    return Object.freeze({ ...this.spec.runtime_context });
  }

  /** True once `close()` has been called. */
  get isClosed(): boolean {
    return this.closed;
  }

  // --- lifecycle ---

  /**
   * Manual escape hatch: re-call CP `/v1/runtimes/{id}/run` or
   * `/v1/experiments/{id}/run` with the original `RunRequest` and replace
   * this runner's in-memory spec with a fresh one.
   *
   * Not auto-scheduled — in v1 the DP materializer refreshes the
   * underlying access token transparently for the agent-session-backed
   * runner. Call this only if you have an explicit reason to mint a new
   * session (e.g. you held a runner across a very long pause).
   */
  async refresh(): Promise<void> {
    if (this.closed) {
      throw new RunnerExpiredError({
        message: "Runner has been closed",
        status: 401,
        code: "runner_expired",
      });
    }
    const fresh = await this.requestFreshSpec();
    this.spec = fresh;
    // The transport has to follow the spec. This used to leave `this.http`
    // bound to the *previous* deployment and session token, so after a
    // refresh `runner.dpEndpoint` and `runner.session_id` reported the new
    // session while every request still went to the old host with the old
    // bearer -- and the usual reason to call refresh() is that the old
    // bearer stopped working, so the calls kept failing while the runner
    // insisted it had a fresh session.
    this.http = this.buildHttp();
  }

  /**
   * Best-effort close — flips a local `isClosed` flag so subsequent
   * `runner.tasks` / `runner.files` / `runner.conversations` calls
   * throw a friendly error. No
   * server-side revoke is performed; future work will route a revoke via
   * the CP locator-token path.
   */
  async close(): Promise<void> {
    this.closed = true;
  }

  // --- internals ---

  private buildHttp(): HttpClient {
    const advanced = this.client.advancedOptions;
    return new HttpClient({
      apiUrl: this.spec.deployment.endpoint,
      token: this.spec.session_token,
      additionalHeaders: advanced.additionalHeaders,
      fetch: advanced.fetch,
      strictSchema: advanced.strictSchema,
    });
  }

  /**
   * A stable handle over whatever client the runner currently holds.
   *
   * The namespaces (`runner.tasks`, …) are built once in the constructor and
   * handed out by reference, so they must not capture a client: they read
   * `this.http` per call, which is what lets {@link refresh} repoint them.
   * Calls after `close()` fail with a clear `RunnerExpiredError` instead of
   * hitting the network with a stale bearer. No 401 retry / refresh logic --
   * that is the DP materializer's job in v1.
   */
  private guardedHttp(): HttpClient {
    const proxy: HttpClient = Object.create(this.http);
    proxy.request = async <T>(
      opts: Parameters<HttpClient["request"]>[0],
    ): Promise<T> => {
      this.assertOpen();
      return this.http.request<T>(opts);
    };
    proxy.stream = async (
      opts: Parameters<HttpClient["stream"]>[0],
    ): Promise<Response> => {
      this.assertOpen();
      return this.http.stream(opts);
    };
    return proxy;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new RunnerExpiredError({
        message: "Runner has been closed",
        status: 401,
        code: "runner_expired",
      });
    }
  }

  private async requestFreshSpec(): Promise<RunnerSpec> {
    const http = this.client.cpHttp;
    const body = toRunRequestBody(this.source.options);
    if (this.source.kind === "runtime") {
      return await http.request<RunnerSpec>({
        method: "POST",
        path: `/v1/runtimes/${encodeURIComponent(this.source.id)}/run`,
        schema: "RunnerSpec",
        body,
      });
    }
    return await http.request<RunnerSpec>({
      method: "POST",
      path: `/v1/experiments/${encodeURIComponent(this.source.id)}/run`,
      schema: "RunnerSpec",
      body,
    });
  }
}
