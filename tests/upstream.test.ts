import { describe, expect, test } from "bun:test";
import { APP_VERSION } from "../src/constants.ts";
import { CodexUpstream } from "../src/upstream.ts";

const snapshot = { accessToken: "token-1", accountId: "account-1", expiresAt: null };

describe("Codex upstream", () => {
  test("aligns cache/session identity and retries once after 401", async () => {
    const requests: RequestInit[] = [];
    const auth = {
      freshSnapshot: async () => snapshot,
      refreshAfterUnauthorized: async () => ({ ...snapshot, accessToken: "token-2" }),
    } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      requests.push(init!);
      return requests.length === 1 ? new Response(null, { status: 401 }) : new Response("data: [DONE]\n\n", { status: 200 });
    });
    const response = await upstream.start({
      body: { prompt_cache_key: "conversation", input: [], stream: true },
      promptCacheKey: "conversation",
      installationId: "installation",
    });
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(2);
    const headers = new Headers(requests[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer token-2");
    expect(headers.get("session_id")).toBe("conversation");
    expect(headers.get("session-id")).toBe("conversation");
    expect(headers.get("x-codex-installation-id")).toBe("installation");
    expect(headers.get("openai-beta")).toBeNull();
    expect(headers.get("originator")).toBe("cursor_codex_local");
    expect(headers.get("user-agent")).toStartWith(`cursor-codex-local/${APP_VERSION} (`);
  });

  test("retries explicit invalid reasoning once without poisoned content", async () => {
    const bodies: any[] = [];
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1
        ? Response.json({ error: { message: "thinking_signature_invalid" } }, { status: 400 })
        : new Response("ok", { status: 200 });
    });
    await upstream.start({
      body: { input: [{ type: "reasoning", id: "r1", encrypted_content: "gAAAA", summary: [{ text: "summary" }] }] },
      promptCacheKey: "conversation",
      installationId: "installation",
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1].input).toEqual([]);
  });

  test("replays turn state and current turn metadata headers", async () => {
    let request: RequestInit | undefined;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      request = init;
      return new Response("ok", { status: 200 });
    });
    await upstream.start({
      body: {
        input: [],
        client_metadata: {
          session_id: "session-1",
          thread_id: "thread-1",
          "x-codex-turn-metadata": '{"turn_id":"turn-1"}',
          "x-codex-window-id": "window-1",
        },
      },
      promptCacheKey: "conversation",
      installationId: "installation",
      turnState: "sticky-1",
      sendResponsesLiteHeader: true,
      attestation: "host-issued-attestation",
    });
    const headers = new Headers(request?.headers);
    expect(headers.get("x-codex-turn-state")).toBe("sticky-1");
    expect(headers.get("x-codex-turn-metadata")).toBe('{"turn_id":"turn-1"}');
    expect(headers.get("x-codex-window-id")).toBe("window-1");
    expect(headers.get("session-id")).toBe("session-1");
    expect(headers.get("session_id")).toBe("session-1");
    expect(headers.get("thread-id")).toBe("thread-1");
    expect(headers.get("x-openai-internal-codex-responses-lite")).toBe("true");
    expect(headers.get("x-oai-attestation")).toBe("host-issued-attestation");
  });

  test("retries transient HTTP failures before exposing a response", async () => {
    let calls = 0;
    const delays: number[] = [];
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, {
      maxRetries: 2,
      sleepFn: async (milliseconds) => { delays.push(milliseconds); },
      fetchFn: async () => {
        calls += 1;
        return calls === 1
          ? new Response("busy", { status: 503, headers: { "retry-after-ms": "7" } })
          : new Response("ok", { status: 200 });
      },
    });
    const response = await upstream.start({ body: { input: [] }, promptCacheKey: "conversation", installationId: "installation" });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(delays).toEqual([7]);
  });

  test("preserves retry guidance when transient HTTP retries are exhausted", async () => {
    const observed: any[] = [];
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, {
      maxRetries: 0,
      fetchFn: async () => new Response("limited", {
        status: 429,
        headers: {
          "retry-after": "3",
          "x-codex-primary-used-percent": "94",
          "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1_000) + 3_600),
        },
      }),
    });
    try {
      await upstream.start({
        body: { input: [] },
        promptCacheKey: "conversation",
        installationId: "installation",
        onRateLimits: (value) => observed.push(value),
      });
      throw new Error("expected rate limit");
    } catch (error) {
      expect((error as any).status).toBe(429);
      expect((error as any).retryAfterMs).toBe(3_000);
      expect((error as Error).message).toContain("primary limit 94% used, resets ");
    }
    expect(observed).toHaveLength(1);
    expect(observed[0].primary.usedPercent).toBe(94);
  });

  test("does not attach a previous request's quota to a headerless 429", async () => {
    let calls = 0;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, {
      maxRetries: 0,
      fetchFn: async () => {
        calls += 1;
        return calls === 1
          ? new Response("ok", { status: 200, headers: { "x-codex-primary-used-percent": "83" } })
          : new Response("limited", { status: 429 });
      },
    });
    await upstream.start({ body: { input: [] }, promptCacheKey: "first", installationId: "installation" });
    try {
      await upstream.start({ body: { input: [] }, promptCacheKey: "second", installationId: "installation" });
      throw new Error("expected rate limit");
    } catch (error) {
      expect((error as any).status).toBe(429);
      expect((error as Error).message).not.toContain("83% used");
    }
  });

  test("does not attach a retry attempt's quota to a later headerless 429", async () => {
    let calls = 0;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, {
      maxRetries: 1,
      sleepFn: async () => {},
      fetchFn: async () => {
        calls += 1;
        return calls === 1
          ? new Response("busy", { status: 503, headers: { "x-codex-primary-used-percent": "83" } })
          : new Response("limited", { status: 429 });
      },
    });
    try {
      await upstream.start({ body: { input: [] }, promptCacheKey: "conversation", installationId: "installation" });
      throw new Error("expected rate limit");
    } catch (error) {
      expect((error as any).status).toBe(429);
      expect((error as Error).message).not.toContain("83% used");
    }
  });

  test("isolates throwing diagnostics and quota observers", async () => {
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async () => new Response("ok", {
      status: 200,
      headers: { "x-codex-primary-used-percent": "12" },
    }));
    const response = await upstream.start({
      body: { input: [] },
      promptCacheKey: "conversation",
      installationId: "installation",
      onRateLimits: () => { throw new Error("quota observer failed"); },
      onDiagnostics: () => { throw new Error("diagnostics observer failed"); },
    });
    expect(response.status).toBe(200);
  });

  test("preserves model-gating errors verbatim", async () => {
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async () => Response.json({
      error: { message: "Model not found gpt-example-free-1p-123" },
    }, { status: 404 }));
    try {
      await upstream.start({ body: { input: [] }, promptCacheKey: "conversation", installationId: "installation" });
      throw new Error("expected model-gating failure");
    } catch (error) {
      expect((error as Error).message).toBe("Model not found gpt-example-free-1p-123");
    }
  });

  test("bounds upstream error bodies before decoding them", async () => {
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async () => new Response("x".repeat(64 * 1024 + 1), { status: 400 }));
    try {
      await upstream.start({ body: { input: [] }, promptCacheKey: "conversation", installationId: "installation" });
      throw new Error("expected oversized error response");
    } catch (error) {
      expect((error as any).status).toBe(502);
      expect((error as any).type).toBe("upstream_protocol_error");
      expect((error as any).code).toBe("upstream_error_response_too_large");
    }
  });

  test("enforces declared upstream response and streamed frame caps", async () => {
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const declared = new CodexUpstream(auth, async () => new Response("", {
      status: 200,
      headers: { "content-length": String(64 * 1024 * 1024 + 1) },
    }));
    await expect(declared.start({
      body: { input: [] },
      promptCacheKey: "declared",
      installationId: "installation",
    })).rejects.toMatchObject({ code: "upstream_response_too_large", type: "upstream_protocol_error" });

    const framed = new CodexUpstream(auth, async () => new Response("x".repeat(1024 * 1024 + 1), { status: 200 }));
    const response = await framed.start({ body: { input: [] }, promptCacheKey: "frame", installationId: "installation" });
    try {
      await response.text();
      throw new Error("expected oversized frame");
    } catch (error) {
      expect((error as any).code).toBe("upstream_frame_too_large");
      expect((error as any).type).toBe("upstream_protocol_error");
    }
  });

  test("repairs orphan reasoning ids and clears cached state before retry", async () => {
    const bodies: any[] = [];
    let callbackBody: any;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1
        ? Response.json({ error: { message: "Item with id 'rs_1' not found. Items are not persisted when store is set to false." } }, { status: 400 })
        : new Response("ok", { status: 200 });
    });
    await upstream.start({
      body: { input: [{ type: "reasoning", id: "rs_1", summary: [{ text: "summary" }] }] },
      promptCacheKey: "conversation",
      installationId: "installation",
      onInvalidReasoning: (body) => { callbackBody = body; },
    });
    expect(callbackBody).toEqual(bodies[1]);
    expect(bodies[1].input).toEqual([]);
  });

  test("repairs a cold-cache summary-only reasoning echo", async () => {
    const bodies: any[] = [];
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return bodies.length === 1
        ? Response.json({ error: { message: "Missing required parameter: input[0].encrypted_content" } }, { status: 400 })
        : new Response("ok", { status: 200 });
    });
    await upstream.start({
      body: {
        input: [
          { type: "reasoning", summary: [{ type: "summary_text", text: "thinking" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
        ],
      },
      promptCacheKey: "conversation",
      installationId: "installation",
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1].input).toEqual([
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
    ]);
  });

  test("falls back from unsupported implicit cache controls and remembers the endpoint capability", async () => {
    const bodies: any[] = [];
    const diagnostics: any[] = [];
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return body.prompt_cache_options
        ? new Response("unsupported field", { status: 400 })
        : new Response("ok", { status: 200 });
    });
    const request = {
      body: {
        input: [],
        prompt_cache_key: "conversation",
        prompt_cache_options: { mode: "implicit", ttl: "30m" },
      },
      promptCacheKey: "conversation",
      installationId: "installation",
      onDiagnostics: (value: unknown) => diagnostics.push(value),
    };
    expect((await upstream.start(request)).status).toBe(200);
    expect((await upstream.start(request)).status).toBe(200);
    expect(bodies).toHaveLength(3);
    expect(bodies.map((body) => !!body.prompt_cache_options)).toEqual([true, false, false]);
    expect(bodies.every((body) => body.prompt_cache_key === "conversation")).toBeTrue();
    expect(diagnostics).toEqual([
      {
        transport: "http",
        cacheMode: "key-only",
        cacheFallback: true,
        responsesLiteHeader: false,
        turnStateReused: false,
        previousResponseReused: false,
        websocketContinuation: null,
        httpFallbackReason: "websocket_disabled",
      },
      {
        transport: "http",
        cacheMode: "key-only",
        cacheFallback: true,
        responsesLiteHeader: false,
        turnStateReused: false,
        previousResponseReused: false,
        websocketContinuation: null,
        httpFallbackReason: "websocket_disabled",
      },
    ]);
  });

  test("does not silently discard explicit cache controls", async () => {
    let calls = 0;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async () => {
      calls += 1;
      return new Response("unsupported field", { status: 400 });
    });
    await expect(upstream.start({
      body: { input: [], prompt_cache_options: { mode: "explicit" } },
      promptCacheKey: "conversation",
      installationId: "installation",
    })).rejects.toThrow("Codex returned HTTP 400");
    expect(calls).toBe(1);
  });
});
