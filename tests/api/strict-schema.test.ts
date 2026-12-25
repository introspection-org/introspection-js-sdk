/**
 * Strict decoding: with `INTROSPECTION_STRICT_SCHEMA=1` (or `strictSchema:
 * true`) a response field the SDK does not model throws `SchemaDriftError`,
 * naming the route and every field by its JSON path.
 *
 * A fake `fetch` stands in for the server, so no network boundary is crossed
 * (AGENTS.md §6 case 1, as in `issues.test.ts`): the payloads carry fields no
 * server sends, which a recording cannot hold. Every resource method under
 * test is the real one; the walk replays its recordings strictly for the
 * real responses.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectorsApi,
  ConversationsApi,
  EndpointsApi,
  EventsApi,
  HttpClient,
  ImagesApi,
  IntrospectionAPIError,
  SchemaDriftError,
} from "@introspection-sdk/introspection-node";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function client(body: unknown, strictSchema?: boolean): HttpClient {
  return new HttpClient({
    apiUrl: "https://api.example.com",
    token: "test-token",
    fetch: (() => Promise.resolve(jsonResponse(body))) as typeof fetch,
    maxRetries: 0,
    strictSchema,
  });
}

const IMAGE = { id: "img-1", name: "base", content_id: "c1" };

function page(records: unknown[], extra: Record<string, unknown> = {}) {
  return {
    records,
    count: records.length,
    total_count: null,
    next: null,
    ...extra,
  };
}

function span(introspection: Record<string, unknown> = {}) {
  return {
    trace_id: "t1",
    span_id: "s1",
    start_time: "2026-11-06T00:00:00Z",
    resource: { service: { name: "agent", version: "1.2.3" } },
    events: [
      { timestamp: "2026-11-06T00:00:00Z", name: "e", attributes: { k: 1 } },
    ],
    attributes: {
      // Open by design: the gen_ai.* nodes, the GenAI messages and parts,
      // and the attribute families the SDK does not type.
      gen_ai: {
        operation: { name: "chat", novel: true },
        usage: { input_tokens: 3, cache_write_tokens: 1 },
        output: {
          messages: [
            {
              role: "assistant",
              parts: [{ type: "text", content: "hi", x: 1 }],
            },
          ],
        },
        brand_new_family: { anything: 1 },
      },
      customer: { tenant: "acme" },
      introspection: { org: { id: "org-1" }, ...introspection },
    },
  };
}

function spanList(data: unknown[], extra: Record<string, unknown> = {}) {
  return {
    object: "list",
    data,
    first_id: null,
    last_id: null,
    has_more: false,
    next: null,
    ...extra,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("strict decoding off (the default)", () => {
  it("tolerates a field the SDK does not model", async () => {
    vi.stubEnv("INTROSPECTION_STRICT_SCHEMA", "");
    const images = new ImagesApi(client({ ...IMAGE, color: "red" }));
    await expect(images.get("img-1")).resolves.toMatchObject({ color: "red" });
  });

  it("stays off when the option says so, whatever the environment", async () => {
    vi.stubEnv("INTROSPECTION_STRICT_SCHEMA", "1");
    const images = new ImagesApi(client({ ...IMAGE, color: "red" }, false));
    await expect(images.get("img-1")).resolves.toMatchObject({ color: "red" });
  });
});

describe("strict decoding on", () => {
  it("names the route and each unmodelled field, list index included", async () => {
    const body = page([IMAGE, { ...IMAGE, color: "red" }], { cursor_v2: "x" });
    const images = new ImagesApi(client(body, true));
    const error = await images.list().then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(SchemaDriftError);
    expect(error).toBeInstanceOf(IntrospectionAPIError);
    const drift = error as SchemaDriftError;
    expect(drift.message).toBe(
      "/v1/images: response fields this SDK does not model: $.records[1].color, $.cursor_v2",
    );
    expect(drift.path).toBe("/v1/images");
    expect(drift.fields).toEqual(["$.records[1].color", "$.cursor_v2"]);
    expect(drift.code).toBe("schema_drift");
  });

  it("turns on from INTROSPECTION_STRICT_SCHEMA", async () => {
    vi.stubEnv("INTROSPECTION_STRICT_SCHEMA", "1");
    const images = new ImagesApi(client({ ...IMAGE, color: "red" }));
    await expect(images.get("img-1")).rejects.toThrow(
      "/v1/images/img-1: response fields this SDK does not model: $.color",
    );
  });

  it("reports a nested span attribute by its path", async () => {
    const body = spanList([span(), span({ novel: 1 })]);
    const conversations = new ConversationsApi(client(body, true));
    await expect(conversations.items.list("conv-1")).rejects.toThrow(
      "/v1/conversations/conv-1/items: response fields this SDK does not model: $.data[1].attributes.introspection.novel",
    );
  });

  it("accepts the modelled introspection.* attributes and open maps", async () => {
    const body = spanList(
      [
        span({
          tool_call_ids: ["call-1"],
          tool_response_ids: ["call-0"],
          agent: { kind: "session", depth: "0", invocation_index: 1 },
          run: { id: "r1", root_id: "r0" },
          task: { id: "t1", run_id: "r1" },
          invocation: { kind: "turn" },
          ingest: { host: "processor-0", time: 1 },
          byok: false,
          termination_reason: "completed",
          history: { position: 2, loaded_messages: 3 },
        }),
      ],
      { compaction: { applied: false, history: [] } },
    );
    const conversations = new ConversationsApi(client(body, true));
    const spans = await conversations.items.list("conv-1");
    expect(spans.data[0]?.attributes.introspection?.tool_call_ids).toEqual([
      "call-1",
    ]);
  });

  it("checks the envelope, even around an empty list", async () => {
    const images = new ImagesApi(client(page([], { cursor_v2: "x" }), true));
    await expect(images.list()).rejects.toThrow(
      "/v1/images: response fields this SDK does not model: $.cursor_v2",
    );
  });

  it("picks the union branch a response matches", async () => {
    const connectors = new ConnectorsApi(
      client(
        {
          status: "authorization_pending",
          mission_id: "m1",
          approval_url: "https://example.com",
          poll_after: 5,
        },
        true,
      ),
    );
    await expect(connectors.connectionToken("conn-1")).rejects.toThrow(
      "/v1/oauth/connections/token: response fields this SDK does not model: $.poll_after",
    );
    const ok = new ConnectorsApi(
      client({ token: "t", token_type: "bearer", scopes: [] }, true),
    );
    await expect(ok.connectionToken("conn-1")).resolves.toMatchObject({
      token: "t",
    });
  });

  it("checks a known event family's payload, not only the open fallback", async () => {
    const event = {
      id: "e1",
      timestamp: "2026-11-06T00:00:00Z",
      event_name: "introspection.feedback",
      payload: { name: "thumbs_up", novel: 1 },
    };
    const events = new EventsApi(client(event, true));
    await expect(events.get("e1")).rejects.toThrow(
      "/v1/events/e1: response fields this SDK does not model: $.payload.novel",
    );
    const later = new EventsApi(
      client(
        {
          ...event,
          event_name: "introspection.added_later",
          payload: { x: 1 },
        },
        true,
      ),
    );
    await expect(later.get("e1")).resolves.toMatchObject({ payload: { x: 1 } });
  });

  it("models every annotation, feedback and judgement payload field the API returns", async () => {
    const event = (event_name: string, payload: Record<string, unknown>) => ({
      id: "e1",
      timestamp: "2026-11-10T05:00:00Z",
      event_name,
      payload,
    });
    const shared = {
      judgement_id: "j1",
      judge_id: "judge-9",
      judge_slug: "helpful",
      judge_type: "online",
      runtime_slug: "hello-mcp",
      result: "pass",
      status: "ok",
      error_class: null,
      error_message: null,
      source_component: "introspection-judge",
      judge_model: "grader-1",
      experiment_arm_id: null,
    };
    const events = new EventsApi(
      client(
        page([
          event("introspection.annotation", {
            member_id: "m1",
            actor_member_id: "m2",
            actor_member_type: "agent",
          }),
          event("introspection.feedback", {
            name: "thumbs_up",
            author_member_id: "m1",
          }),
          event("introspection.judgement", {
            ...shared,
            kind: "verdict",
            reasoning: "fine",
            definition_hash: "abc123",
            engine_version: "1.2.3",
            judge_provider: "anthropic",
            contract_version: "3",
            sequence_hash: "def456",
            scores: { grounded: 0.92, polite: 0.4 },
            input_tokens: 120,
            output_tokens: 30,
            total_tokens: 150,
          }),
          event("introspection.judgement", {
            ...shared,
            kind: "egress",
            scores: { q1: 90 },
            questions: { q1: "Is it personal data?" },
            policy_id: "no-pii",
            policy_action: "egress",
            reason: "personal data",
            request_host: "example.com",
            request_method: "POST",
            request_path: "/v1/upload",
          }),
        ]),
        true,
      ),
    );
    const listed = await events.list({ event_name: "introspection.judgement" });
    expect(listed.records).toHaveLength(4);
  });

  it("models the member a routine skip belongs to", async () => {
    const body = page([
      {
        id: "e1",
        timestamp: "2026-11-19T05:00:00Z",
        event_name: "introspection.routines.skipped",
        payload: {
          routine_id: "r1",
          trigger_type: "schedule",
          slot: "2026-11-19T05:00:00Z",
          task_id: null,
          reason: "conditions_not_met",
          event: null,
          member_id: "m1",
        },
      },
    ]);
    const events = new EventsApi(client(body, true));
    const listed = await events.list({
      event_name: "introspection.routines.skipped",
    });
    expect(listed.records).toHaveLength(1);
  });

  it("models every issue event action", async () => {
    const base = {
      issue_id: "i1",
      revision: 1,
      member_id: "m1",
      actor_member_id: "m2",
      actor_member_type: "agent",
    };
    const changes = {
      status: { before: "open", after: "waiting" },
      attachments: {
        added: [{ id: "a1", kind: "link", url: "https://x.test/1" }],
        removed: [{ id: "a2", kind: "span", trace_id: "t", span_id: "s" }],
      },
    };
    const payloads = [
      { ...base, action: "created", data: { title: "Checkout times out" } },
      { ...base, action: "updated", changes },
      { ...base, action: "commented", comment: "Raised to 60s." },
      { ...base, action: "deleted" },
    ];
    const events = new EventsApi(
      client(
        page(
          payloads.map((payload) => ({
            id: "e1",
            timestamp: "2026-11-10T05:00:00Z",
            event_name: "introspection.issue",
            payload,
          })),
        ),
        true,
      ),
    );
    const listed = await events.list({ event_name: "introspection.issue" });
    expect(listed.records).toHaveLength(4);

    const stray = new EventsApi(
      client(
        page([
          {
            id: "e1",
            timestamp: "2026-11-10T05:00:00Z",
            event_name: "introspection.issue",
            payload: { ...base, action: "deleted", comment: "no" },
          },
        ]),
        true,
      ),
    );
    await expect(
      stray.list({ event_name: "introspection.issue" }),
    ).rejects.toThrow("$.records[0].payload.comment");
  });

  it("checks an event page", async () => {
    const events = new EventsApi(
      client(
        page([
          {
            id: "e1",
            timestamp: "2026-11-06T00:00:00Z",
            event_name: "introspection.feedback",
            payload: { name: "thumbs_up" },
            shard: 3,
          },
        ]),
        true,
      ),
    );
    await expect(
      events.list({ event_name: "introspection.feedback", lookback: "24h" }),
    ).rejects.toThrow(
      "/v1/events: response fields this SDK does not model: $.records[0].shard",
    );
  });

  it("models project display ID prefixes, recipe agents and training specs and the issue display key", async () => {
    const strictGet = <T>(schema: string, body: unknown) =>
      client(body, true).request<T>({ method: "GET", path: "/v1/x", schema });
    const project = {
      id: "p1",
      org_id: "o1",
      deployment_id: "d1",
      name: "SDK",
      description: null,
      display_id_prefixes: {
        issue: "I",
        report: "R",
        observation: "F",
        task: "T",
      },
    };
    await expect(strictGet("Project", project)).resolves.toEqual(project);
    const renamed = { ...project, slug: "sdk", previous_slugs: ["old-sdk"] };
    await expect(strictGet("Project", renamed)).resolves.toEqual(renamed);
    await expect(
      strictGet("Project", {
        ...project,
        display_id_prefixes: { ...project.display_id_prefixes, novel: "N" },
      }),
    ).rejects.toThrow("$.display_id_prefixes.novel");
    const recipe = {
      ...{ id: "r1", org_id: "o1", project_id: "p1", repository_id: "g1" },
      ...{ name: "r", slug: "r", git_ref: "main", git_commit_sha: "abc" },
      agents: ["agent", "triage"],
      issue_providers: null,
      created_by_member_id: "m1",
      created_at: "2026-11-06T00:00:00Z",
      updated_at: "2026-11-06T00:00:00Z",
    };
    await expect(strictGet("Recipe", recipe)).resolves.toEqual(recipe);
    const trained = {
      ...recipe,
      training_specs: [
        {
          path: "training/prompt-router.yaml",
          name: "prompt-router",
          agent: "triage",
          provider: "fireworks",
          base_model: "qwen3-8b",
          method: "sft",
          datasets: ["router-traces"],
          exclude: [],
        },
        { path: "training/minimal.yaml", name: "minimal" },
      ],
    };
    await expect(strictGet("Recipe", trained)).resolves.toEqual(trained);
    await expect(
      strictGet("Recipe", { ...recipe, training_specs: null }),
    ).resolves.toEqual({ ...recipe, training_specs: null });
    await expect(
      strictGet("Recipe", {
        ...trained,
        training_specs: [{ ...trained.training_specs[1], epochs: 3 }],
      }),
    ).rejects.toThrow("$.training_specs[0].epochs");
    const issue = { id: "i1", display_index: 7, display_key: "I-7" };
    await expect(strictGet("Issue", issue)).resolves.toEqual(issue);
  });

  it("models runtime enabled, disabled_at, git_commit_sha and MCP requirements, org sign-in, issue warnings and the run caller's time zone", async () => {
    const strictGet = <T>(schema: string, body: unknown) =>
      client(body, true).request<T>({ method: "GET", path: "/v1/x", schema });
    const runtime = {
      id: "rt1",
      enabled: false,
      disabled_at: "2026-11-06T00:00:00Z",
      git_commit_sha: "a".repeat(40),
      // Open: members beyond the declared ones are the image metadata as reported.
      image_build_metadata: {
        image_tag: "t",
        built_at: "2026-11-06T00:00:00Z",
        cli_version: "0.81.0",
        harbor_adapter_version: "0.16.0",
        not_yet_reported: { nested: 1 },
      },
      mcp_requirements: [
        {
          slug: "hello-mcp",
          environment: "production",
          state: "ready",
          mcp_server_id: "hello-mcp",
          connector_id: null,
          connector_provider: "github",
          candidate_connector_ids: ["c1", "c2"],
          connection_id: null,
          connection_status: "active",
          mcp_required: true,
          endpoint_id: null,
          mcp_server_url: "https://mcp.example.com",
          mcp_server_url_source: "a_source_this_sdk_predates",
          detail: null,
        },
      ],
    };
    await expect(strictGet("Runtime", runtime)).resolves.toEqual(runtime);
    const org = {
      id: "o1",
      name: "Acme",
      slug: "acme",
      external_org_id: null,
      hosted_git: true,
      sign_in: {
        passkey_requirement: "except_sso",
        restrict_invites_to_domains: false,
      },
    };
    await expect(strictGet("Organization", org)).resolves.toEqual(org);
    const issue = { id: "i1", warnings: ["comments beyond 500 left out"] };
    await expect(strictGet("Issue", issue)).resolves.toEqual(issue);
    const spec = {
      runtime_context: {
        caller: { timezone: "Europe/Paris", locale: "fr-FR" },
      },
    };
    await expect(strictGet("RunnerSpec", spec)).resolves.toEqual(spec);
  });

  it("decodes each routine trigger type, an unknown type, and omitted filter keys", async () => {
    const strictGet = (body: unknown) =>
      client(body, true).request<unknown>({
        method: "GET",
        path: "/v1/x",
        schema: "Routine",
      });
    const routine = {
      id: "r1",
      routine_metadata: {
        repositories: [{ repo: "acme/app", ref: null, depth: 1 }],
        conditions: [
          { type: "no_live_task_for_routine", runtime_group_id: null },
        ],
        synthesis_max_conversations: null,
      },
      triggers: [
        { id: "t1", type: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" },
        { id: "t2", type: "schedule", cron: "0 17 * * 5" },
        {
          id: "t3",
          type: "slack",
          event_types: ["slack.reaction.added"],
          channel_ids: ["C1"],
          emoji: ["eyes"],
        },
        { id: "t4", type: "slack", event_types: ["slack.reaction.added"] },
        {
          id: "t5",
          type: "github",
          event_types: ["github.push"],
          repository_ids: ["1"],
          branches: ["main"],
        },
        {
          id: "t6",
          type: "linear",
          event_types: ["linear.issue.created"],
          to_states: ["Todo"],
        },
        {
          id: "t7",
          type: "webhook",
          connector_slug: "orders",
          event_types: ["*"],
          payload_fields: { status: ["paid"] },
        },
        { id: "t8", type: "jira", project_keys: ["ENG"], filter: { x: 1 } },
      ],
    };
    await expect(strictGet(routine)).resolves.toEqual(routine);
    await expect(
      strictGet({
        id: "r1",
        triggers: [{ id: "t1", type: "schedule", cron: "0 9 * * *", x: 1 }],
      }),
    ).rejects.toBeInstanceOf(SchemaDriftError);
    await expect(
      strictGet({
        id: "r1",
        triggers: [
          { id: "t1", type: "slack", event_types: [], payload_fields: {} },
        ],
      }),
    ).rejects.toBeInstanceOf(SchemaDriftError);
    await expect(
      strictGet({
        id: "r1",
        triggers: [
          { id: "t1", type: "linear", event_types: [], team_ids: ["T1"] },
        ],
      }),
    ).rejects.toBeInstanceOf(SchemaDriftError);
    const newer = {
      id: "r1",
      routine_metadata: { repositories: [], conditions: [], later_key: 1 },
    };
    await expect(strictGet(newer)).resolves.toEqual(newer);
    await expect(
      strictGet({ id: "r1", budget_exhausted: null }),
    ).rejects.toBeInstanceOf(SchemaDriftError);
  });

  it("models an endpoint's training provider and the training kind", async () => {
    const records = [
      { id: "e1", kind: "training", training_provider: "fireworks" },
      { id: "e2", kind: "llm", training_provider: "tinker" },
      { id: "e3", kind: "api", training_provider: null },
    ];
    const endpoints = new EndpointsApi(client(page(records), true));
    const out: unknown[] = [];
    for await (const e of endpoints.list()) out.push(e);
    expect(out).toEqual(records);
  });

  it("models a Baseten training key", async () => {
    const records = [
      { id: "e1", kind: "training", training_provider: "baseten" },
    ];
    const endpoints = new EndpointsApi(client(page(records), true));
    const out: unknown[] = [];
    for await (const e of endpoints.list()) out.push(e);
    expect(out).toEqual(records);
  });

  describe("an inference endpoint", () => {
    const inferenceEndpoint = (status: string) => ({
      id: "e1",
      kind: "inference",
      name: "prompt-router-tuned",
      host: "model-abc123.api.baseten.co",
      training_provider: null,
      inference: {
        backend: "baseten",
        training_task_id: "01a232ce-ecfd-7686-a105-bdc2b67d9862",
        checkpoint: "bt://loops:qzkmg8q/sampler_weights/final",
        base_model: "zai-org/GLM-5.3-Flash",
        instance_type: "RTX-PRO-6000:8",
        min_replicas: 0,
        max_replicas: 1,
        hf_secret_name: null,
        hf_endpoint_id: "44444444-4444-4444-4444-444444444444",
        deploy_id: "33333333-3333-3333-3333-333333333333",
        status,
        failure_reason: null,
        base_url:
          "https://model-abc123.api.baseten.co/environments/production/sync/v1",
        model: "abc123",
        backend_ref: { model_id: "abc123", deployment_id: "dep1" },
        requested_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:05:00Z",
      },
    });

    it("reads its deployment", async () => {
      const endpoints = new EndpointsApi(
        client(inferenceEndpoint("active"), true),
      );
      const endpoint = await endpoints.get("e1");
      expect(endpoint.kind).toBe("inference");
      expect(endpoint.inference?.backend).toBe("baseten");
      expect(endpoint.inference?.status).toBe("active");
      expect(endpoint.inference?.model).toBe("abc123");
      expect(endpoint.inference?.backend_ref.model_id).toBe("abc123");
    });

    it("passes a status this SDK predates through as sent", async () => {
      const endpoints = new EndpointsApi(
        client(inferenceEndpoint("draining"), true),
      );
      const endpoint = await endpoints.get("e1");
      expect(endpoint.inference?.status).toBe("draining");
    });

    it("models a Fireworks key's deployment shapes", async () => {
      const shapes = [
        {
          name: "accounts/fireworks/deploymentShapes/rft-qwen3-8b",
          display_name: "Qwen3 8B LoRA",
          accelerator_type: "NVIDIA_H100_80GB",
          accelerator_count: 1,
          precision: "BF16",
        },
      ];
      const endpoints = new EndpointsApi(client(shapes, true));
      await expect(
        endpoints.inferenceShapes("e1", "accounts/acme/models/tuned"),
      ).resolves.toEqual(shapes);
    });
  });

  it("models connection integrations, the org's live subscription, endpoint and discovery fields, and a member's own connection", async () => {
    const strictGet = <T>(schema: string, body: unknown) =>
      client(body, true).request<T>({ method: "GET", path: "/v1/x", schema });
    const decoded: [string, unknown][] = [
      ["Project", { id: "p1", connection_integrations: ["google_workspace"] }],
      ["Organization", { id: "o1", subscription_live: true }],
      ["Endpoint", { id: "e1", metadata: { integration_id: "i1" } }],
      [
        "ConnectorOAuthDiscoveryResponse",
        { issuer: "https://idp", revocation_endpoint: "https://idp/revoke" },
      ],
      [
        "AppConnection",
        {
          id: "c1",
          app: "gmail",
          integration_id: "i1",
          runtime_group_id: null,
          token_expires_at: "2026-11-06T01:00:00Z",
        },
      ],
    ];
    for (const [schema, body] of decoded)
      await expect(strictGet(schema, body)).resolves.toEqual(body);
  });

  describe("the Workload Authorization Grant fields", () => {
    const strictGet = <T>(schema: string, body: unknown) =>
      client(body, true).request<T>({ method: "GET", path: "/v1/x", schema });

    it("decodes them where the server sends them", async () => {
      const decoded: [string, unknown][] = [
        ["Application", { id: "a1", assertion_profile: "typed" }],
        [
          "ApplicationIdp",
          {
            id: "i1",
            grant_profile: "wag",
            tenant_claim: "tid",
            tenant_value: "acme",
            required_claims: { azp: "agent" },
          },
        ],
        [
          "Connector",
          {
            id: "c1",
            auth_mode: "workload_grant",
            assertion_audience: "https://as.example.com",
            assertion_algorithm: "ML-DSA-65",
          },
        ],
      ];
      for (const [schema, body] of decoded)
        await expect(strictGet(schema, body)).resolves.toEqual(body);
    });

    it("decodes them null, and a response from a server that predates them", async () => {
      const decoded: [string, unknown][] = [
        ["Application", { id: "a1", name: "app" }],
        ["ApplicationIdp", { id: "i1", issuer: "https://idp" }],
        ["Connector", { id: "c1", auth_mode: "static" }],
        ["Application", { id: "a1", assertion_profile: null }],
        [
          "ApplicationIdp",
          {
            id: "i1",
            grant_profile: null,
            tenant_claim: null,
            tenant_value: null,
            required_claims: null,
          },
        ],
        ["Connector", { id: "c1", assertion_algorithm: null }],
      ];
      for (const [schema, body] of decoded)
        await expect(strictGet(schema, body)).resolves.toEqual(body);
    });
  });

  it("leaves a request that names no schema alone", async () => {
    const http = client({ anything: 1 }, true);
    await expect(
      http.request<{ anything: number }>({ method: "GET", path: "/v1/raw" }),
    ).resolves.toEqual({ anything: 1 });
  });

  it("fails loudly on a schema key the generated file lacks", async () => {
    const http = client({}, true);
    await expect(
      http.request<object>({
        method: "GET",
        path: "/v1/raw",
        schema: "NotGenerated",
      }),
    ).rejects.toThrow('strict schema: no schema for "NotGenerated"');
  });

  it("models a known website's sign-in fields", async () => {
    const app = {
      slug: "example",
      name: "Example",
      signed_in_url: "https://example.test/home",
      sign_out_url: "https://example.test/logout",
      sessions_url: "https://example.test/sessions",
      sign_in_hosts: ["login.example.test"],
      domains: ["example.test"],
    };
    const http = client({ data: [app] }, true);
    await expect(
      new ConnectorsApi(http).searchCustomApps({ q: "example" }),
    ).resolves.toEqual([app]);
  });
});
