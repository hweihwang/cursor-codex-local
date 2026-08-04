import { describe, expect, test } from "bun:test";
import {
  ClinePassClient,
  ClinePassPool,
  clinePassKeychainServices,
  discoverClinePassKeys,
  type ClinePassModel,
} from "../src/clinepass.ts";
import { createRequestHandler } from "../src/server.ts";
import type { JsonObject } from "../src/types.ts";
import { clineTestServerDependencies } from "./provider-test-helpers.ts";

const KIMI: ClinePassModel = {
  publicId: "ccl-kimi-k3",
  upstreamId: "cline-pass/kimi-k3",
  displayName: "Kimi K3 (ClinePass)",
};

function okSse(): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function okJson(): Response {
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    model: KIMI.upstreamId,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  });
}

function errorResponse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { message } }, { status, headers });
}

function fetchQueue(handlers: Array<(key: string) => Response>): {
  fetchImpl: typeof fetch;
  calls: Array<{ key: string; body: JsonObject }>;
} {
  const calls: Array<{ key: string; body: JsonObject }> = [];
  let index = 0;
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const key = String((init?.headers as Record<string, string>).authorization).slice(7);
    calls.push({ key, body: JSON.parse(String(init?.body)) as JsonObject });
    const handler = handlers[Math.min(index, handlers.length - 1)]!;
    index += 1;
    return handler(key);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("ClinePass key discovery", () => {
  test("reads primary and numbered Keychain services, skipping gaps and duplicates", async () => {
    const store = new Map([
      ["CLINEPASS_API_KEY", "key-a"],
      ["CLINEPASS_API_KEY_3", "key-c"],
      ["CLINEPASS_API_KEY_4", "key-a"],
    ]);
    const keys = await discoverClinePassKeys(async (service) => store.get(service) ?? null);
    expect(keys).toEqual(["key-a", "key-c"]);
    expect(clinePassKeychainServices()[0]).toBe("CLINEPASS_API_KEY");
    expect(clinePassKeychainServices()[2]).toBe("CLINEPASS_API_KEY_3");
    expect(clinePassKeychainServices()).toHaveLength(8);
  });

  test("propagates Keychain operational errors instead of treating them as missing", async () => {
    await expect(discoverClinePassKeys(async (service) => {
      if (service === "CLINEPASS_API_KEY_2") throw new Error("Keychain unavailable");
      return null;
    })).rejects.toThrow("Keychain unavailable");
  });
});

describe("ClinePassPool", () => {
  test("routes a stable identity to the same key and round-robins anonymous requests", () => {
    const pool = new ClinePassPool(["a", "b", "c"]);
    const first = pool.acquire("thread-1", new Set())!;
    const second = pool.acquire("thread-1", new Set())!;
    expect(second.index).toBe(first.index);
    const anonymous = new Set([pool.acquire(null, new Set())!.index, pool.acquire(null, new Set())!.index, pool.acquire(null, new Set())!.index]);
    expect(anonymous.size).toBe(3);
  });

  test("skips cooling and dead keys", () => {
    const pool = new ClinePassPool(["a", "b"]);
    pool.cooldown(0, 60_000);
    expect(pool.acquire(null, new Set())!.index).toBe(1);
    pool.markDead(1);
    expect(pool.acquire(null, new Set())).toBeNull();
    expect(pool.nextAvailableAt(new Set())).toBeGreaterThan(Date.now());
  });

  test("keeps identity ranking stable when an unrelated key becomes unavailable", () => {
    let identity = "";
    let selected = 0;
    for (let index = 0; index < 100; index += 1) {
      identity = `thread-${index}`;
      selected = new ClinePassPool(["a", "b", "c"]).acquire(identity, new Set())!.index;
      if (selected !== 0) break;
    }
    expect(selected).not.toBe(0);
    for (const unavailable of [0, 1, 2].filter((index) => index !== selected)) {
      const pool = new ClinePassPool(["a", "b", "c"]);
      expect(pool.acquire(identity, new Set())!.index).toBe(selected);
      pool.cooldown(unavailable, 60_000);
      expect(pool.acquire(identity, new Set())!.index).toBe(selected);
    }
  });
});

function dependencies(client: ClinePassClient) {
  return clineTestServerDependencies(client, false);
}

function request(init: RequestInit = {}, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    ...init,
    headers: { authorization: "Bearer secret", ...headers },
  });
}

const KIMI_BODY = JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }], stream: true });

describe("ClinePass pooling and failover", () => {
  test("fails over to the next key on quota exhaustion and cools the limited key", async () => {
    const { fetchImpl, calls } = fetchQueue([
      () => errorResponse(429, "quota exhausted", { "retry-after": "30" }),
      () => okSse(),
    ]);
    const failoverLog: string[] = [];
    const client = new ClinePassClient({
      pool: new ClinePassPool([
        { id: "00000000-0000-4000-8000-000000000011", label: "Primary", key: "key-a" },
        { id: "00000000-0000-4000-8000-000000000012", label: "Secondary", key: "key-b" },
      ]),
      fetchImpl,
      onFailover: (m) => failoverLog.push(m),
    });
    const handler = createRequestHandler(await dependencies(client));

    const first = await handler(request({ body: KIMI_BODY }, { "x-cursor-thread-id": "thread-1" }));
    expect(first.status).toBe(200);
    await first.text();
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((call) => call.key))).toEqual(new Set(["key-a", "key-b"]));
    const healthy = calls[1]!.key;
    expect(failoverLog.some((message) => message.includes("quota-limited"))).toBe(true);
    expect(failoverLog.some((message) => message.includes("Primary") || message.includes("Secondary"))).toBe(true);
    expect(failoverLog.every((message) => !message.includes("key #"))).toBe(true);

    // The exhausted key is skipped while cooling, even for a different conversation.
    const second = await handler(request({ body: KIMI_BODY }, { "x-cursor-thread-id": "thread-2" }));
    expect(second.status).toBe(200);
    await second.text();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.key).toBe(healthy);
  });

  test("sticks one conversation to one key for prefix-cache locality", async () => {
    const { fetchImpl, calls } = fetchQueue([() => okSse()]);
    const client = new ClinePassClient({ pool: new ClinePassPool(["key-a", "key-b", "key-c"]), fetchImpl });
    const handler = createRequestHandler(await dependencies(client));
    for (let index = 0; index < 4; index += 1) {
      const response = await handler(request({ body: KIMI_BODY }, { "x-cursor-thread-id": "thread-sticky" }));
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(new Set(calls.map((call) => call.key)).size).toBe(1);
  });

  test("round-robins anonymous HTTP requests instead of pinning the model to one key", async () => {
    const { fetchImpl, calls } = fetchQueue([() => okJson()]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
    })));
    const body = JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }] });
    for (let index = 0; index < 4; index += 1) {
      const response = await handler(request({ body }));
      expect(response.status).toBe(200);
      await response.json();
    }
    expect(calls.map((call) => call.key)).toEqual(["key-a", "key-b", "key-a", "key-b"]);
  });

  test("removes an auth-rejected key from the pool", async () => {
    const { fetchImpl, calls } = fetchQueue([
      () => errorResponse(401, "invalid key"),
      () => okSse(),
    ]);
    const client = new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
      onFailover: () => { throw new Error("observer failed"); },
    });
    const handler = createRequestHandler(await dependencies(client));
    const first = await handler(request({ body: KIMI_BODY }));
    expect(first.status).toBe(200);
    await first.text();
    expect(calls.map((call) => call.key)).toEqual(["key-a", "key-b"]);
    const second = await handler(request({ body: KIMI_BODY }));
    expect(second.status).toBe(200);
    await second.text();
    expect(calls.map((call) => call.key)).toEqual(["key-a", "key-b", "key-b"]);
  });

  test("does not fail over on a request-shape 400", async () => {
    const { fetchImpl, calls } = fetchQueue([() => errorResponse(400, "bad request")]);
    const client = new ClinePassClient({ pool: new ClinePassPool(["key-a", "key-b"]), fetchImpl });
    const handler = createRequestHandler(await dependencies(client));
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(1);
  });

  test("keeps the full internal cooldown while bounding client Retry-After", async () => {
    const { fetchImpl, calls } = fetchQueue([() => errorResponse(429, "quota exhausted", { "retry-after": "3600" })]);
    const pool = new ClinePassPool(["key-a"]);
    const client = new ClinePassClient({ pool, fetchImpl });
    const handler = createRequestHandler(await dependencies(client));
    const first = await handler(request({ body: KIMI_BODY }));
    expect(first.status).toBe(429);
    await first.text();
    expect(first.headers.get("retry-after")).toBe("60");
    expect(pool.nextAvailableAt(new Set())! - Date.now()).toBeGreaterThan(3_500_000);
    const second = await handler(request({ body: KIMI_BODY }));
    expect(second.status).toBe(429);
    const body = await second.json() as JsonObject;
    expect((body.error as JsonObject).message).toContain("cooling down");
    expect(calls).toHaveLength(1);
    expect(second.headers.get("retry-after")).toBe("60");
  });

  test("returns synthesized 429 on the request that exhausts every key", async () => {
    const { fetchImpl, calls } = fetchQueue([() => errorResponse(429, "quota exhausted", { "retry-after": "30" })]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
    })));
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(429);
    expect((await response.json() as any).error.message).toBe("all 2 ClinePass API keys are cooling down or rejected");
    expect(response.headers.get("retry-after")).toBe("30");
    expect(calls).toHaveLength(2);
  });

  test("tries another key on retryable server errors", async () => {
    const { fetchImpl, calls } = fetchQueue([
      () => errorResponse(503, "upstream overloaded"),
      () => okSse(),
    ]);
    const client = new ClinePassClient({ pool: new ClinePassPool(["key-a", "key-b"]), fetchImpl });
    const handler = createRequestHandler(await dependencies(client));
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(200);
    await response.text();
    expect(calls.map((call) => call.key)).toEqual(["key-a", "key-b"]);
  });

  test("fails over on fetch errors before output", async () => {
    const { fetchImpl, calls } = fetchQueue([
      () => { throw new TypeError("network disconnected"); },
      () => okSse(),
    ]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
    })));
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`"content":"ok"`);
    expect(calls).toHaveLength(2);
  });

  test("fails over after a bounded response-header timeout", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls === 2) return okSse();
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
      headersTimeoutMs: 20,
    })));
    const startedAt = Date.now();
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(200);
    await response.text();
    expect(calls).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  for (const [name, failedResponse] of [
    ["missing SSE", () => new Response(null, { status: 200 })],
    ["an empty pre-output stream", () => new Response("", { headers: { "content-type": "text/event-stream" } })],
    ["malformed SSE", () => new Response("data: not-json\n\n", { headers: { "content-type": "text/event-stream" } })],
    ["oversized SSE", () => new Response(`data: {"padding":"${"x".repeat(1024 * 1024)}"}\n\n`, { headers: { "content-type": "text/event-stream" } })],
  ] as const) {
    test(`fails over on ${name} before the first event`, async () => {
      const { fetchImpl, calls } = fetchQueue([failedResponse, () => okSse()]);
      const handler = createRequestHandler(await dependencies(new ClinePassClient({
        pool: new ClinePassPool(["key-a", "key-b"]),
        fetchImpl,
      })));
      const response = await handler(request({ body: KIMI_BODY }));
      expect(response.status).toBe(200);
      await response.text();
      expect(calls).toHaveLength(2);
    });
  }

  test("fails over when metadata precedes malformed SSE before output", async () => {
    const metadata = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1 } })}\n\ndata: not-json\n\n`;
    const { fetchImpl, calls } = fetchQueue([
      () => new Response(metadata, { headers: { "content-type": "text/event-stream" } }),
      () => okSse(),
    ]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
    })));
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"content":"ok"');
    expect(calls).toHaveLength(2);
  });

  test("fails over on an outputless terminal stream before exposure", async () => {
    const outputless = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    const { fetchImpl, calls } = fetchQueue([
      () => new Response(outputless, { headers: { "content-type": "text/event-stream" } }),
      () => okSse(),
    ]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
    })));
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"content":"ok"');
    expect(calls).toHaveLength(2);
  });

  for (const [name, failedResponse] of [
    ["invalid JSON", () => new Response("not-json")],
    ["semantically invalid JSON", () => Response.json({})],
    ["null content without another output", () => Response.json({ choices: [{ message: { content: null } }] })],
    ["empty tool calls", () => Response.json({ choices: [{ message: { content: null, tool_calls: [] } }] })],
    ["malformed tool calls", () => Response.json({ choices: [{ message: { content: null, tool_calls: [{}] } }] })],
    ["oversized JSON", () => Response.json({ padding: "x".repeat(4 * 1024 * 1024) })],
  ] as const) {
    test(`fails over on ${name} non-stream responses`, async () => {
      const { fetchImpl, calls } = fetchQueue([failedResponse, () => okJson()]);
      const handler = createRequestHandler(await dependencies(new ClinePassClient({
        pool: new ClinePassPool(["key-a", "key-b"]),
        fetchImpl,
      })));
      const response = await handler(request({
        body: JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }] }),
      }));
      expect(response.status).toBe(200);
      expect((await response.json() as JsonObject).model).toBe("ccl-kimi-k3");
      expect(calls).toHaveLength(2);
    });
  }

  test("accepts null content when a valid tool call is present", async () => {
    const { fetchImpl, calls } = fetchQueue([() => Response.json({
      model: "cline-pass/kimi-k3",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }],
        },
        finish_reason: "tool_calls",
      }],
    })]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a"]),
      fetchImpl,
    })));
    const response = await handler(request({
      body: JSON.stringify({
        model: "ccl-kimi-k3",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
      }),
    }));
    expect(response.status).toBe(200);
    const completion = await response.json() as JsonObject;
    expect(((completion.choices as JsonObject[])[0]!.message as JsonObject).tool_calls).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  test("times out a trickled non-stream body without extending the deadline", async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const trickle = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode("{"));
        timer = setInterval(() => controller.enqueue(encoder.encode(" ")), 4);
      },
      cancel() {
        if (timer) clearInterval(timer);
      },
    }));
    const { fetchImpl, calls } = fetchQueue([trickle, () => okJson()]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
      firstEventTimeoutMs: 25,
    })));
    const startedAt = Date.now();
    const response = await handler(request({
      body: JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(response.status).toBe(200);
    await response.json();
    expect(calls).toHaveLength(2);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  test("does not fail over after a validated event becomes client-visible", async () => {
    const visibleThenMalformed = () => new Response(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "visible" }, finish_reason: null }] })}\n\ndata: not-json\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
    const { fetchImpl, calls } = fetchQueue([visibleThenMalformed, () => okSse()]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      pool: new ClinePassPool(["key-a", "key-b"]),
      fetchImpl,
    })));
    const response = await handler(request({ body: KIMI_BODY }));
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain(`"content":"visible"`);
    expect(text).toContain("malformed upstream SSE JSON");
    expect(calls).toHaveLength(1);
  });

  test("bounds unusable error bodies while preserving HTTP status", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(8 * 1024)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchImpl } = fetchQueue([() => new Response(body, { status: 429, headers: { "retry-after": "5" } })]);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "key-a", fetchImpl })));
    const response = await handler(request({ body: KIMI_BODY }));
    expect(response.status).toBe(429);
    expect((await response.json() as any).error.message).toContain("cooling down");
    expect(cancelled).toBeTrue();
  });
});
