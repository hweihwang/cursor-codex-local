import { describe, expect, test } from "bun:test";
import { CLINEPASS_MODELS, ClinePassClient, ClinePassPool, resolveClinePassModel } from "../src/clinepass.ts";
import { createRequestHandler } from "../src/server.ts";
import type { JsonObject, ResponseTelemetry, UpstreamAttemptTelemetry } from "../src/types.ts";
import { clineTestServerDependencies } from "./provider-test-helpers.ts";

const KIMI = CLINEPASS_MODELS[0]!;

function chatCompletion(model = KIMI.upstreamId): JsonObject {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

function chatSse(model = KIMI.upstreamId): Response {
  const events = [
    { id: "chatcmpl-1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "he" } }] },
    { id: "chatcmpl-1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: "llo" }, finish_reason: "stop" }] },
    { id: "chatcmpl-1", object: "chat.completion.chunk", model, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function fetchCapture(response: () => Response): { fetchImpl: typeof fetch; calls: Array<{ url: string; init: RequestInit; body: JsonObject }> } {
  const calls: Array<{ url: string; init: RequestInit; body: JsonObject }> = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body)) as JsonObject });
    return response();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function dependencies(clinePass: ClinePassClient | null) {
  return clineTestServerDependencies(clinePass);
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1${path}`, { ...init, headers: { authorization: "Bearer secret", ...init.headers } });
}

describe("ClinePass models", () => {
  test("resolves only published ClinePass model ids", () => {
    expect(resolveClinePassModel("ccl-kimi-k3")?.upstreamId).toBe("cline-pass/kimi-k3");
    expect(resolveClinePassModel("cline-pass/kimi-k3")?.publicId).toBe("ccl-kimi-k3");
    expect(resolveClinePassModel("ccl-gpt-5.6-sol-max")).toBeUndefined();
    expect(resolveClinePassModel(undefined)).toBeUndefined();
  });

  test("rejects insecure base URLs", () => {
    expect(() => new ClinePassClient({ apiKey: "k", baseUrl: "http://api.cline.bot/api/v1" })).toThrow("HTTPS");
    expect(() => new ClinePassClient({ apiKey: "k", baseUrl: "https://user:pw@api.cline.bot/api/v1" })).toThrow("credentials");
    expect(() => new ClinePassClient({ apiKey: "k", baseUrl: "http://[::1]:8080/v1" })).not.toThrow();
  });

  test("guards environment base URL overrides but allows explicit HTTPS bases", () => {
    const previousBase = process.env.CLINEPASS_BASE_URL;
    const previousUnsafe = process.env.CLINEPASS_ALLOW_UNSAFE_BASE_URL;
    try {
      process.env.CLINEPASS_BASE_URL = "https://example.test/v1";
      delete process.env.CLINEPASS_ALLOW_UNSAFE_BASE_URL;
      expect(() => new ClinePassClient({ apiKey: "k" })).toThrow("CLINEPASS_ALLOW_UNSAFE_BASE_URL=1");
      expect(() => new ClinePassClient({ apiKey: "k", baseUrl: "https://programmatic.test/v1" })).not.toThrow();
      process.env.CLINEPASS_ALLOW_UNSAFE_BASE_URL = "1";
      expect(() => new ClinePassClient({ apiKey: "k" })).not.toThrow();
    } finally {
      if (previousBase === undefined) delete process.env.CLINEPASS_BASE_URL;
      else process.env.CLINEPASS_BASE_URL = previousBase;
      if (previousUnsafe === undefined) delete process.env.CLINEPASS_ALLOW_UNSAFE_BASE_URL;
      else process.env.CLINEPASS_ALLOW_UNSAFE_BASE_URL = previousUnsafe;
    }
  });

  test("lists ClinePass models only when the client is configured", async () => {
    const withClient = await createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "k", fetchImpl: fetchCapture(chatSse).fetchImpl })))(request("/v1/models"));
    expect((await withClient.json() as any).data.map((model: any) => model.id)).toEqual(["ccl-gpt-5.6-sol-max", "ccl-kimi-k3"]);
    const withoutClient = await createRequestHandler(await dependencies(null))(request("/v1/models"));
    expect((await withoutClient.json() as any).data.map((model: any) => model.id)).toEqual(["ccl-gpt-5.6-sol-max"]);
  });
});

describe("ClinePass chat completions", () => {
  test("converts a Cursor Responses-shaped agent request end to end", async () => {
    const sse = [
      { choices: [{ index: 0, delta: { reasoning: "planning " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "ApplyPatch", arguments: "" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"input\":\"*** Begin Patch\"}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const { fetchImpl, calls } = fetchCapture(() => new Response(
      sse.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ));
    const handler = createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "cline-key", fetchImpl })));
    const response = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-kimi-k3",
        instructions: "Use repository tools.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Patch it." }] }],
        tools: [{ type: "custom", name: "ApplyPatch", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } }],
        reasoning: { effort: "max", summary: "auto" },
        store: true,
        prompt_cache_options: { mode: "implicit" },
        stream: true,
      }),
    }));
    expect(response.status).toBe(200);
    const upstream = calls[0]!.body;
    expect(upstream.model).toBe("cline-pass/kimi-k3");
    expect(upstream.input).toBeUndefined();
    expect(upstream.instructions).toBeUndefined();
    expect(upstream.store).toBeUndefined();
    expect(upstream.prompt_cache_options).toBeUndefined();
    expect(upstream.reasoning_effort).toBe("max");
    const messages = upstream.messages as JsonObject[];
    expect(messages[0]).toEqual({ role: "system", content: "Use repository tools." });
    expect(messages[1]).toEqual({ role: "user", content: "Patch it." });
    const tool = (upstream.tools as JsonObject[])[0]!.function as JsonObject;
    expect(tool.name).toBe("ApplyPatch");
    expect((tool.parameters as JsonObject).required).toEqual(["input"]);
    const text = await response.text();
    expect(text).toContain("reasoning_content");
    expect(text).toContain("*** Begin Patch");
    expect(text).toContain("custom_tool_call");
    expect(text).toContain("response_items");
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  test("defaults omitted stream to non-streaming upstream and downstream", async () => {
    const { fetchImpl, calls } = fetchCapture(() => Response.json(chatCompletion()));
    const handler = createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "cline-key", fetchImpl })));
    const response = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-kimi-k3",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "run", parameters: { type: "object" } } }],
        tool_choice: "auto",
        max_tokens: 1024,
      }),
    }));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.cline.bot/api/v1/chat/completions");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer cline-key");
    expect(calls[0]!.body.model).toBe("cline-pass/kimi-k3");
    expect(calls[0]!.body.stream).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>).accept).toBe("application/json");
    expect(calls[0]!.body.messages).toEqual([{ role: "user", content: "hi" }]);
    expect((calls[0]!.body.tools as unknown[]).length).toBe(1);
    expect(calls[0]!.body.tool_choice).toBe("auto");
    expect(calls[0]!.body.max_tokens).toBe(1024);
    const completion = await response.json() as any;
    expect(completion.model).toBe("ccl-kimi-k3");
    expect(completion.choices[0].message.content).toBe("hello");
    expect(completion.usage.total_tokens).toBe(4);
  });

  test("unwraps the ClinePass success envelope for Kimi non-stream completions", async () => {
    const { fetchImpl } = fetchCapture(() => Response.json({ success: true, data: chatCompletion() }));
    const handler = createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "cline-key", fetchImpl })));
    const response = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }] }),
    }));

    expect(response.status).toBe(200);
    const completion = await response.json() as any;
    expect(completion.model).toBe("ccl-kimi-k3");
    expect(completion.choices[0].message.content).toBe("hello");
    expect(completion.success).toBeUndefined();
    expect(completion.data).toBeUndefined();
  });

  test("keeps standard Chat completions strict and attributes errors to the provider", async () => {
    const { fetchImpl } = fetchCapture(() => Response.json({ success: true, data: chatCompletion("vendor-model") }));
    const client = new ClinePassClient({
      apiKey: "vendor-key",
      baseUrl: "https://vendor.test/v1",
      chatCompatibility: "standard",
      providerName: "Vendor Chat",
      fetchImpl,
    });

    await expect(client.chatCompletions(
      { messages: [{ role: "user", content: "hi" }] },
      { publicId: "vendor", upstreamId: "vendor-model", displayName: "Vendor" },
      new AbortController().signal,
    )).rejects.toThrow("Vendor Chat returned invalid completion JSON");
  });

  test("streams upstream chunks with the public model id and a terminal marker", async () => {
    const { fetchImpl, calls } = fetchCapture(chatSse);
    const handler = createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "cline-key", fetchImpl })));
    const response = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-kimi-k3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(calls[0]!.body.stream).toBe(true);
    expect(text.startsWith(": connected\n\n")).toBe(true);
    expect(text).toContain(`"model":"ccl-kimi-k3"`);
    expect(text).not.toContain("cline-pass/kimi-k3");
    expect(text).toContain(`"content":"he"`);
    expect(text).toContain(`"total_tokens":5`);
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  test("records credential failover attempts without exposing credential values", async () => {
    const attempts: UpstreamAttemptTelemetry[] = [];
    const client = new ClinePassClient({
      pool: new ClinePassPool([{ id: "first", key: "bad" }, { id: "second", key: "good" }]),
      fetchImpl: (async (_url, init) => new Headers(init?.headers).get("authorization") === "Bearer bad"
        ? Response.json({ error: { message: "rejected" } }, { status: 401 })
        : Response.json(chatCompletion())) as typeof fetch,
    });
    const result = await client.chatCompletions(
      { messages: [{ role: "user", content: "hi" }] },
      KIMI,
      new AbortController().signal,
      null,
      "kimi_preserved_thinking",
      (attempt) => attempts.push(attempt),
    );
    await result.response.body?.cancel();
    expect(attempts).toMatchObject([
      { attempt: 1, credentialPosition: 1, status: 401, outcome: "auth_error" },
      { attempt: 2, credentialPosition: 2, status: 200, outcome: "succeeded" },
    ]);
    expect(JSON.stringify(attempts)).not.toContain("bad");
    expect(JSON.stringify(attempts)).not.toContain("good");
  });

  test("uses the expanded response-header wait only for declared long-context requests", async () => {
    const delayedFetch = (async () => {
      await Bun.sleep(10);
      return Response.json(chatCompletion());
    }) as unknown as typeof fetch;
    const raw = { messages: [{ role: "user", content: "x".repeat(270 * 1024) }] };
    await expect(new ClinePassClient({ apiKey: "key", fetchImpl: delayedFetch, headersTimeoutMs: 1 }).chatCompletions(
      raw,
      KIMI,
      new AbortController().signal,
    )).rejects.toThrow("response-header timeout after 1ms");
    const admitted = await new ClinePassClient({ apiKey: "key", fetchImpl: delayedFetch, headersTimeoutMs: 1 }).chatCompletions(
      raw,
      { ...KIMI, contextWindowTokens: 1_000_000 },
      new AbortController().signal,
    );
    expect(admitted.response.status).toBe(200);
    await admitted.response.body?.cancel();
  });

  test("reports run-safe Chat context, usage, cost, attempts, and only trailing tool results", async () => {
    const completion = chatCompletion();
    completion.usage = {
      prompt_tokens: 210_090,
      completion_tokens: 7,
      total_tokens: 210_097,
      prompt_tokens_details: { cached_tokens: 200_000, cache_write_tokens: 5_000 },
      completion_tokens_details: { reasoning_tokens: 3 },
      cost: 0.630285,
    };
    const { fetchImpl } = fetchCapture(() => Response.json(completion));
    const deps = await clineTestServerDependencies(
      new ClinePassClient({ apiKey: "cline-key", fetchImpl }),
      false,
      { contextWindowTokens: 1_000_000, cursorMaxMode: true },
    );
    const snapshots: ResponseTelemetry[] = [];
    deps.onResponse = (snapshot) => snapshots.push(snapshot);
    const handler = createRequestHandler(deps);
    const send = async (user: string, finalResult = "new result") => {
      const response = await handler(request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "ccl-kimi-k3",
          user,
          messages: [
            { role: "user", content: "old" },
            { role: "assistant", tool_calls: [{ id: "old", type: "function", function: { name: "run", arguments: "{}" } }] },
            { role: "tool", tool_call_id: "old", content: "old result" },
            { role: "assistant", content: "continued" },
            { role: "user", content: "new" },
            { role: "assistant", tool_calls: [{ id: "new", type: "function", function: { name: "run", arguments: "{}" } }] },
            { role: "tool", tool_call_id: "new", content: finalResult },
          ],
        }),
      }));
      expect(response.status).toBe(200);
      await response.text();
    };
    await send("same-run");
    await send("same-run");
    await send("different-run");
    await send("same-run", "divergent result");
    expect(snapshots.map(({ requestNumber, runNumber, branchNumber }) => ({ requestNumber, runNumber, branchNumber }))).toEqual([
      { requestNumber: 1, runNumber: 1, branchNumber: 1 },
      { requestNumber: 2, runNumber: 1, branchNumber: 1 },
      { requestNumber: 3, runNumber: 2, branchNumber: 1 },
      { requestNumber: 4, runNumber: 1, branchNumber: 2 },
    ]);
    expect(snapshots[0]).toMatchObject({
      contextWindowTokens: 1_000_000,
      clientToolResults: 1,
      firstOutputMs: expect.any(Number),
      upstreamAttempts: [{ credentialPosition: 1, status: 200, outcome: "succeeded" }],
      usage: {
        prompt_tokens: 210_090,
        prompt_tokens_details: { cached_tokens: 200_000, cache_write_tokens: 5_000 },
        completion_tokens_details: { reasoning_tokens: 3 },
        cost: 0.630285,
      },
    });
    expect(snapshots[0]!.requestBytes).toBeGreaterThan(0);
  });

  test("records a terminal client-aborted outcome when a Chat stream is cancelled", async () => {
    let upstreamCancelled = false;
    const { fetchImpl } = fetchCapture(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"choices":[{"index":0,"delta":{"content":"started"},"finish_reason":null}]}\n\n',
        ));
      },
      cancel() {
        upstreamCancelled = true;
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const deps = await dependencies(new ClinePassClient({ apiKey: "cline-key", fetchImpl }));
    const snapshots: ResponseTelemetry[] = [];
    deps.onResponse = (snapshot) => snapshots.push(snapshot);
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-kimi-k3", user: "cancel-run", messages: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel("client disconnected");
    await Bun.sleep(0);
    expect(upstreamCancelled).toBeTrue();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      requestNumber: 1,
      runNumber: 1,
      branchNumber: 1,
      terminalOutcome: "client_aborted",
      status: null,
      errorCode: "client_aborted",
      usage: null,
      upstreamAttempts: [{ outcome: "aborted" }],
    });
  });

  test("synthesizes pool exhaustion with status, type, and bounded Retry-After", async () => {
    const { fetchImpl } = fetchCapture(() => Response.json(
      { error: { message: "clinepass quota exhausted", type: "rate_limit" } },
      { status: 429, headers: { "retry-after": "30" } },
    ));
    const handler = createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "cline-key", fetchImpl })));
    const response = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    const error = await response.json() as any;
    expect(error.error.message).toBe("the ClinePass API key is cooling down");
    expect(error.error.type).toBe("rate_limit_error");
  });

  test("returns an HTTP error when malformed SSE arrives before output", async () => {
    const { fetchImpl } = fetchCapture(() => new Response("data: not-json\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }));
    const handler = createRequestHandler(await dependencies(new ClinePassClient({ apiKey: "cline-key", fetchImpl })));
    const response = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-kimi-k3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(response.status).toBe(502);
    const body = await response.json() as any;
    expect(body.error.message).toContain("malformed upstream SSE JSON");
  });

  test("rejects redirects without allowing fetch to follow the credential", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(null, { status: 302, headers: { location: "https://attacker.test/steal" } });
    }) as typeof fetch;
    const handler = createRequestHandler(await dependencies(new ClinePassClient({
      apiKey: "cline-key",
      baseUrl: "https://programmatic.test/v1",
      fetchImpl,
    })));
    const response = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(response.status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://programmatic.test/v1/chat/completions");
    expect(calls[0]!.init.redirect).toBe("error");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer cline-key");
  });

  test("rejects ClinePass model ids when the client is not configured", async () => {
    const response = await createRequestHandler(await dependencies(null))(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-kimi-k3", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(response.status).toBe(400);
    expect((await response.json() as any).error.code).toBe("model_not_found");
  });
});
