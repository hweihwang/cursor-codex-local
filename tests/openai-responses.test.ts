import { describe, expect, test } from "bun:test";
import { ApiCredentialPool } from "../src/api-credential-pool.ts";
import { OpenAIResponsesUpstream } from "../src/openai-responses.ts";
import type { UpstreamRequest } from "../src/upstream.ts";

function request(overrides: Partial<UpstreamRequest> = {}): UpstreamRequest {
  return {
    body: { model: "gpt-test", input: [], stream: true, store: false },
    promptCacheKey: "conversation",
    installationId: "installation",
    ...overrides,
  };
}

describe("standard OpenAI Responses transport", () => {
  test("uses the /responses path and only standard bearer/content headers", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://api.openai.com/v1",
      pool: new ApiCredentialPool([{ id: "credential", key: "secret" }]),
      fetchImpl: (async (input, init) => {
        captured = { url: String(input), init: init! };
        return new Response("data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"ok\"}]}]}}\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch,
    });
    await upstream.start(request({
      turnState: "private-turn-state",
      sendResponsesLiteHeader: true,
      attestation: "attestation",
    }));
    expect(captured!.url).toBe("https://api.openai.com/v1/responses");
    const headers = new Headers(captured!.init.headers);
    expect(headers.get("authorization")).toBe("Bearer secret");
    expect([...headers.keys()].sort()).toEqual(["accept", "authorization", "content-type"]);
    expect(captured!.init.redirect).toBe("error");
  });

  test("fails over before output, marks auth failures dead, and never crosses the provider pool", async () => {
    const keys: string[] = [];
    const attempts: NonNullable<UpstreamRequest["onAttempt"]> extends (attempt: infer T) => void ? T[] : never = [];
    const pool = new ApiCredentialPool([
      { id: "one", key: "bad" },
      { id: "two", key: "good" },
    ]);
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool,
      onFailover: () => { throw new Error("observer failed"); },
      fetchImpl: (async (_input, init) => {
        const key = new Headers(init?.headers).get("authorization")!.slice(7);
        keys.push(key);
        return key === "bad"
          ? Response.json({ error: { message: "rejected" } }, { status: 401 })
          : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
      }) as typeof fetch,
    });
    expect((await upstream.start(request({ promptCacheKey: "", onAttempt: (attempt) => attempts.push(attempt) }))).status).toBe(200);
    expect(keys).toEqual(["bad", "good"]);
    expect(pool.usableCount).toBe(1);
    expect(attempts).toMatchObject([
      { attempt: 1, credentialPosition: 1, status: 401, outcome: "auth_error" },
      { attempt: 2, credentialPosition: 2, status: 200, outcome: "succeeded" },
    ]);
  });

  test("fails over when malformed SSE arrives before client-visible output", async () => {
    const keys: string[] = [];
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool: new ApiCredentialPool([
        { id: "one", key: "malformed" },
        { id: "two", key: "good" },
      ]),
      firstEventTimeoutMs: 50,
      idleEventTimeoutMs: 50,
      fetchImpl: (async (_input, init) => {
        const key = new Headers(init?.headers).get("authorization")!.slice(7);
        keys.push(key);
        return key === "malformed"
          ? new Response('data: {"type":"response.created"}\n\ndata: not-json\n\n')
          : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
      }) as typeof fetch,
    });
    const response = await upstream.start(request({ promptCacheKey: "" }));
    expect(keys).toEqual(["malformed", "good"]);
    expect(await response.text()).toContain('"delta":"ok"');
  });

  test("fails over after unannounced tool arguments that cannot expose output", async () => {
    const keys: string[] = [];
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool: new ApiCredentialPool([
        { id: "one", key: "malformed" },
        { id: "two", key: "good" },
      ]),
      fetchImpl: (async (_input, init) => {
        const key = new Headers(init?.headers).get("authorization")!.slice(7);
        keys.push(key);
        return key === "malformed"
          ? new Response('data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{}"}\n\ndata: not-json\n\n')
          : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
      }) as typeof fetch,
    });
    const response = await upstream.start(request({ promptCacheKey: "conversation" }));
    expect(keys).toEqual(["malformed", "good"]);
    expect(await response.text()).toContain('"delta":"ok"');
  });

  test("fails over and cancels an outputless completed response before exposure", async () => {
    const keys: string[] = [];
    let cancelled = false;
    const outputless = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool: new ApiCredentialPool([{ id: "one", key: "empty" }, { id: "two", key: "good" }]),
      fetchImpl: (async (_input, init) => {
        const key = new Headers(init?.headers).get("authorization")!.slice(7);
        keys.push(key);
        return key === "empty"
          ? new Response(outputless)
          : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
      }) as typeof fetch,
    });
    const response = await upstream.start(request({ promptCacheKey: "" }));
    expect(await response.text()).toContain('"delta":"ok"');
    expect(keys).toEqual(["empty", "good"]);
    expect(cancelled).toBeTrue();
  });

  test("classifies terminal SSE auth failures inside the credential pool", async () => {
    const keys: string[] = [];
    const pool = new ApiCredentialPool([
      { id: "one", key: "bad" },
      { id: "two", key: "good" },
    ]);
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool,
      fetchImpl: (async (_input, init) => {
        const key = new Headers(init?.headers).get("authorization")!.slice(7);
        keys.push(key);
        return key === "bad"
          ? new Response([
            'data: {"type":"response.output_item.added","item":{"type":"reasoning","id":"rs_1"}}',
            'data: {"type":"response.failed","response":{"status":"failed","error":{"message":"Unauthorized","status":401}}}',
            "",
          ].join("\n\n"))
          : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
      }) as typeof fetch,
    });
    const first = await upstream.start(request({ promptCacheKey: "" }));
    expect(await first.text()).toContain('"delta":"ok"');
    const second = await upstream.start(request({ promptCacheKey: "" }));
    await second.text();
    expect(keys).toEqual(["bad", "good", "good"]);
    expect(pool.usableCount).toBe(1);
  });

  for (const [name, status] of [["quota", 429], ["retryable server", 503]] as const) {
    test(`fails over on terminal SSE ${name} failures before output`, async () => {
      const keys: string[] = [];
      const upstream = new OpenAIResponsesUpstream({
        baseUrl: "https://example.com/v1",
        pool: new ApiCredentialPool([{ id: "one", key: "failed" }, { id: "two", key: "good" }]),
        fetchImpl: (async (_input, init) => {
          const key = new Headers(init?.headers).get("authorization")!.slice(7);
          keys.push(key);
          return key === "failed"
            ? new Response(`data: ${JSON.stringify({
              type: "response.failed",
              response: { status: "failed", error: { message: `${name} failure`, status } },
            })}\n\n`)
            : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
        }) as typeof fetch,
      });
      const response = await upstream.start(request({ promptCacheKey: "" }));
      expect(await response.text()).toContain('"delta":"ok"');
      expect(keys).toEqual(["failed", "good"]);
    });
  }

  test("honors a full terminal SSE cooldown inside the credential pool", async () => {
    const pool = new ApiCredentialPool([{ id: "one", key: "limited" }]);
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool,
      fetchImpl: (async () => new Response(`data: ${JSON.stringify({
        type: "response.failed",
        response: {
          status: "failed",
          error: { message: "quota failure", status: 429, retry_after: 3_600 },
        },
      })}\n\n`)) as unknown as typeof fetch,
    });
    const startedAt = Date.now();
    await expect(upstream.start(request())).rejects.toThrow("cooling down or rejected");
    expect(pool.nextAvailableAt(new Set())!).toBeGreaterThan(startedAt + 3_599_000);
  });

  test("bounds a stalled HTTP error body while preserving auth classification", async () => {
    const keys: string[] = [];
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const pool = new ApiCredentialPool([{ id: "one", key: "bad" }, { id: "two", key: "good" }]);
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool,
      firstEventTimeoutMs: 20,
      fetchImpl: (async (_input, init) => {
        const key = new Headers(init?.headers).get("authorization")!.slice(7);
        keys.push(key);
        return key === "bad"
          ? new Response(stalled, { status: 401 })
          : new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
      }) as typeof fetch,
    });
    const response = await upstream.start(request({ promptCacheKey: "" }));
    await response.text();
    expect(keys).toEqual(["bad", "good"]);
    expect(cancelled).toBeTrue();
    expect(pool.usableCount).toBe(1);
  });

  test("does not fail over after a client-visible Responses event", async () => {
    let calls = 0;
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool: new ApiCredentialPool([{ id: "one", key: "first" }, { id: "two", key: "second" }]),
      fetchImpl: (async () => {
        calls += 1;
        return new Response('data: {"type":"response.output_text.delta","delta":"visible"}\n\ndata: not-json\n\n');
      }) as unknown as typeof fetch,
    });
    const response = await upstream.start(request({ promptCacheKey: "" }));
    await expect(response.text()).rejects.toThrow("malformed upstream SSE JSON");
    expect(calls).toBe(1);
  });

  test("cancels the generic upstream stream when the downstream consumer disconnects", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"visible"}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool: new ApiCredentialPool([{ id: "one", key: "key" }]),
      fetchImpl: (async () => new Response(stream)) as unknown as typeof fetch,
    });
    const response = await upstream.start(request());
    await response.body!.cancel("client disconnected");
    await Bun.sleep(0);
    expect(cancelled).toBeTrue();
  });

  test("rejects redirects before forwarding credentials to another origin", async () => {
    const upstream = new OpenAIResponsesUpstream({
      baseUrl: "https://example.com/v1",
      pool: new ApiCredentialPool([{ id: "one", key: "key" }]),
      fetchImpl: (async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } })) as unknown as typeof fetch,
    });
    await expect(upstream.start(request())).rejects.toThrow("redirects are not allowed");
  });
});
