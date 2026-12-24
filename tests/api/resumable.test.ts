import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventType,
  RateLimitError,
  TaskRunsApi,
  type StreamOptions,
} from "@introspection-sdk/introspection-node";
import type { AGUIEvent } from "@introspection-sdk/types";

const encoder = new TextEncoder();

interface Frame {
  id?: string;
  event: string;
  data: unknown;
}

function frameText({ id, event, data }: Frame): string {
  return (
    (id !== undefined ? `id: ${id}\n` : "") +
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  );
}

function content(id: string, delta: string): Frame {
  return {
    id,
    event: "ag_ui",
    data: { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m", delta },
  };
}

const FINISH: Frame = {
  id: "c-0",
  event: "ag_ui",
  data: { type: EventType.RUN_FINISHED, threadId: "t", runId: "run-1" },
};

/** A stream that emits `frames` then closes cleanly (DP closed it = done). */
function clean(...frames: Frame[]): () => Response {
  return () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const f of frames)
            controller.enqueue(encoder.encode(frameText(f)));
          controller.close();
        },
      }),
    );
}

/**
 * A stream that emits `frames` then errors mid-flight (severed connection).
 * Pull-based: chunks are delivered on demand before the error, because
 * `controller.error()` resets any still-queued chunks (Streams spec), which
 * would otherwise drop frames enqueued in the same tick.
 */
function severed(...frames: Frame[]): () => Response {
  return () => {
    let i = 0;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (i < frames.length) {
            controller.enqueue(encoder.encode(frameText(frames[i++])));
          } else {
            controller.error(new Error("connection reset"));
          }
        },
      }),
    );
  };
}

/** An attach the DP refuses with `429` (run not attachable yet). */
function rateLimited(retryAfterS: number | null): () => never {
  return () => {
    throw new RateLimitError({
      message: "HTTP 429",
      status: 429,
      code: null,
      requestId: null,
      body: { status: "provisioning" },
      retryAfter: retryAfterS,
    });
  };
}

class FakeHttp {
  streamCalls = 0;
  /** The `Last-Event-ID` header seen on each attach (null when absent). */
  lastEventIds: (string | null)[] = [];
  queries: unknown[] = [];

  constructor(private readonly streams: Array<() => Response>) {}

  async request<T>(): Promise<T> {
    throw new Error("request() must not be called by the resumable stream");
  }

  async stream(opts: {
    path: string;
    query?: Record<string, unknown>;
    headers?: Record<string, string>;
  }): Promise<Response> {
    this.queries.push(opts.query);
    this.lastEventIds.push(opts.headers?.["Last-Event-ID"] ?? null);
    const factory = this.streams[this.streamCalls];
    this.streamCalls += 1;
    if (!factory) throw new Error("connection reset");
    return factory();
  }
}

async function deltas(
  http: FakeHttp,
  opts: StreamOptions = {},
): Promise<string[]> {
  const api = new TaskRunsApi(http as never);
  const out: string[] = [];
  for await (const ev of api.stream("task-1", "run-1", opts)) {
    const e = ev as AGUIEvent & { delta?: string };
    if (e.type === EventType.TEXT_MESSAGE_CONTENT) out.push(e.delta ?? "");
  }
  return out;
}

const FAST: StreamOptions = { backoffMs: 1 };

describe("stream (transparent resume)", () => {
  it("clean completion → single attach, no reconnect", async () => {
    const http = new FakeHttp([
      clean(content("1", "a"), content("2", "b"), FINISH),
    ]);
    expect(await deltas(http, FAST)).toEqual(["a", "b"]);
    expect(http.streamCalls).toBe(1);
    expect(http.lastEventIds).toEqual(["0"]); // replay output produced before the first attach
  });

  it("asks for a browser's pictures at the same width on every attach", async () => {
    const http = new FakeHttp([
      severed(content("1", "a")),
      clean(content("2", "b"), FINISH),
    ]);
    await deltas(http, { ...FAST, width: 480 });
    expect(http.queries).toEqual([{ width: 480 }, { width: 480 }]);
  });

  it("mid-turn drop → re-attaches with Last-Event-ID, gap-free", async () => {
    const http = new FakeHttp([
      severed(content("1", "a"), content("2", "b")),
      clean(content("3", "c"), FINISH),
    ]);
    expect(await deltas(http, FAST)).toEqual(["a", "b", "c"]);
    expect(http.streamCalls).toBe(2);
    // Reconnect resumes from the last content-frame id the client saw.
    expect(http.lastEventIds).toEqual(["0", "2"]);
  });

  it("resume cursor tracks numeric content ids, not control `c-` ids", async () => {
    const heartbeat: Frame = {
      id: "c-9",
      event: "heartbeat",
      data: { runId: "run-1" },
    };
    const http = new FakeHttp([
      severed(content("5", "a"), heartbeat),
      clean(content("6", "b"), FINISH),
    ]);
    expect(await deltas(http, FAST)).toEqual(["a", "b"]);
    expect(http.lastEventIds).toEqual(["0", "5"]); // "c-9" is not a cursor
  });

  it("429 readiness → backs off and attaches, never surfaced to caller", async () => {
    const http = new FakeHttp([
      rateLimited(0),
      rateLimited(0),
      clean(content("1", "a"), FINISH),
    ]);
    expect(await deltas(http, FAST)).toEqual(["a"]);
    expect(http.streamCalls).toBe(3); // two 429s + one live attach
  });

  it("advances the readiness backoff exponent on each 429", async () => {
    // The 429 branch used to leave `reconnects` pinned at 0, so every wait
    // was drawn from the same flat 0-baseMs window: against a run that stays
    // unattachable, roughly 1200 attach attempts inside the default timeout.
    const http = new FakeHttp([
      rateLimited(null),
      rateLimited(null),
      rateLimited(null),
      clean(content("1", "a"), FINISH),
    ]);
    const attempts: number[] = [];
    const api = new TaskRunsApi(http as never);
    for await (const ev of api.stream("task-1", "run-1", {
      ...FAST,
      emitReconnectEvents: true,
    })) {
      const e = ev as AGUIEvent & {
        name?: string;
        value?: { reason?: string; attempt?: number };
      };
      if (
        e.name === "introspection.reconnect" &&
        e.value?.reason === "readiness"
      ) {
        attempts.push(e.value.attempt ?? -1);
      }
    }
    expect(attempts).toEqual([1, 2, 3]);
  });

  it("exhausts reconnects with no progress → throws", async () => {
    const http = new FakeHttp([severed(), severed(), severed(), severed()]);
    await expect(
      deltas(http, { backoffMs: 1, maxReconnects: 2 }),
    ).rejects.toThrow();
    expect(http.streamCalls).toBe(3); // initial + maxReconnects, then give up
  });

  it("forward progress resets the reconnect budget", async () => {
    // Each attach delivers one new event then drops; progress keeps it alive
    // well past maxReconnects until the turn finally completes.
    const http = new FakeHttp([
      severed(content("1", "a")),
      severed(content("2", "b")),
      severed(content("3", "c")),
      clean(content("4", "d"), FINISH),
    ]);
    expect(await deltas(http, { backoffMs: 1, maxReconnects: 1 })).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    expect(http.streamCalls).toBe(4);
  });
});

describe("stream decoding follows the client's strictSchema", () => {
  const unknown: Frame = { id: "2", event: "ag_ui", data: { type: "NOPE" } };

  class StrictHttp extends FakeHttp {
    constructor(
      readonly strictSchema: boolean | undefined,
      streams: Array<() => Response>,
    ) {
      super(streams);
    }
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a strict client rejects an event type newer than this SDK", async () => {
    vi.stubEnv("INTROSPECTION_STRICT_SCHEMA", "");
    const http = new StrictHttp(true, [
      clean(content("1", "a"), unknown, FINISH),
    ]);
    await expect(deltas(http, FAST)).rejects.toThrow();
    expect(http.streamCalls).toBe(1);
  });

  it("a client that turns it off passes the event through over the environment", async () => {
    vi.stubEnv("INTROSPECTION_STRICT_SCHEMA", "1");
    const http = new StrictHttp(false, [
      clean(content("1", "a"), unknown, FINISH),
    ]);
    expect(await deltas(http, FAST)).toEqual(["a"]);
  });

  it("a client with no setting follows the environment", async () => {
    vi.stubEnv("INTROSPECTION_STRICT_SCHEMA", "1");
    const http = new StrictHttp(undefined, [
      clean(content("1", "a"), unknown, FINISH),
    ]);
    await expect(deltas(http, FAST)).rejects.toThrow();
  });
});
