import { describe, expect, test } from "bun:test";
import { AppError } from "../src/errors.ts";
import { Logger } from "../src/log.ts";
import { createRequestHandler, streamRetryDelayMs, type ServerDependencies } from "../src/server.ts";

function upstreamSse(events: Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function dependencies(responseFactory = () => upstreamSse([
  { type: "response.output_text.delta", item_id: "m1", delta: "hello" },
  { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 1 } } },
])): ServerDependencies {
  return {
    config: { host: "127.0.0.1", port: 0, tunnel: false, defaultModel: "ccl-gpt-5.5", defaultReasoningEffort: "high", verbose: false },
    proxyKey: "secret",
    installationId: "11111111-1111-4111-8111-111111111111",
    instanceNonce: "test-instance",
    models: [{
      slug: "gpt-5.5",
      publicId: "ccl-gpt-5.5",
      displayName: "GPT",
      defaultReasoningEffort: "high",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      useResponsesLite: false,
      supportsParallelToolCalls: true,
      supportsPriority: true,
      supportsWebSearch: true,
      inputModalities: ["text", "image"],
      supportsImageDetailOriginal: true,
      supportsReasoningSummary: true,
      supportVerbosity: true,
      defaultVerbosity: "low",
    }],
    upstream: { start: async () => responseFactory() },
    logger: new Logger(false),
  };
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1${path}`, { ...init, headers: { authorization: "Bearer secret", ...init.headers } });
}

describe("HTTP boundary", () => {
  test("honors bounded upstream Retry-After separately from retry backoff", () => {
    expect(streamRetryDelayMs(new AppError("limited", 429, "rate_limit_error", null, 30_000, true), 1)).toBe(30_000);
    expect(streamRetryDelayMs(new AppError("limited", 429, "rate_limit_error", null, 90_000, true), 1)).toBe(60_000);
    expect(streamRetryDelayMs(new Error("transient"), 10)).toBe(4_000);
  });

  test("exposes only a non-sensitive public health route", async () => {
    const handler = createRequestHandler(dependencies());
    const health = await handler(new Request("http://127.0.0.1/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", instance_nonce: "test-instance" });
    expect((await handler(new Request("http://127.0.0.1/v1/models"))).status).toBe(401);
    expect((await handler(request("/settings"))).status).toBe(404);
  });

  test("authenticates model discovery", async () => {
    const response = await createRequestHandler(dependencies())(request("/v1/models"));
    expect(response.status).toBe(200);
    expect((await response.json() as any).data.map((model: any) => model.id)).toEqual([
      "ccl-gpt-5.5",
      "ccl-gpt-5.5-low",
      "ccl-gpt-5.5-medium",
      "ccl-gpt-5.5-high",
      "ccl-gpt-5.5-xhigh",
    ]);
  });

  test("streams mapped Chat chunks and a terminal marker", async () => {
    const response = await createRequestHandler(dependencies())(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-gpt-5.5", input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(text).toContain('"content":"hello"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"error"');
  });

  test("reports truncated upstream streams as errors", async () => {
    const response = await createRequestHandler(dependencies(() => upstreamSse([
      { type: "response.output_text.delta", item_id: "m1", delta: "partial" },
    ])))(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(text).toContain("upstream_protocol_error");
    expect(text).toContain("before a terminal response event");
  });

  test("retries a retryable stream failure only before visible output", async () => {
    let calls = 0;
    const deps = dependencies(() => {
      calls += 1;
      return calls === 1
        ? upstreamSse([{ type: "response.failed", response: { error: { code: "server_overloaded", message: "busy", retry_after_ms: 0 } } }])
        : upstreamSse([
          { type: "response.output_text.delta", item_id: "m1", delta: "recovered" },
          { type: "response.completed", response: { status: "completed" } },
        ]);
    });
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(calls).toBe(2);
    expect(text).toContain("recovered");
    expect(text).not.toContain('"error"');
  });

  test("repairs streamed invalid reasoning and clears sticky state before retry", async () => {
    const requests: any[] = [];
    const deps = dependencies();
    deps.upstream = {
      start: async (upstreamRequest) => {
        requests.push({ body: structuredClone(upstreamRequest.body), turnState: upstreamRequest.turnState });
        if (requests.length === 1) {
          upstreamRequest.onTurnState?.("poisoned-state");
          return upstreamSse([{
            type: "response.failed",
            response: { error: { code: "thinking_signature_invalid", message: "invalid reasoning signature" } },
          }]);
        }
        return upstreamSse([
          { type: "response.output_text.delta", item_id: "m1", delta: "recovered" },
          { type: "response.completed", response: { status: "completed" } },
        ]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [reasoningItem(1), { role: "user", content: "continue" }], stream: true }),
    }));
    const text = await response.text();
    const repaired = requests[1].body.input.find((item: any) => item.type === "reasoning");
    expect(requests).toHaveLength(2);
    expect(repaired).toBeUndefined();
    expect(requests[1].turnState).toBeNull();
    expect(text).toContain("recovered");
    expect(text).not.toContain('"error"');
  });

  test("does not retry after emitting model output", async () => {
    let calls = 0;
    const deps = dependencies(() => {
      calls += 1;
      return upstreamSse([
        { type: "response.output_text.delta", item_id: "m1", delta: "partial" },
        { type: "response.failed", response: { error: { code: "server_overloaded", message: "busy", retry_after_ms: 0 } } },
      ]);
    });
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(calls).toBe(1);
    expect(text).toContain("partial");
    expect(text).toContain("server_overloaded");
  });

  test("prioritizes explicit cache identity and forwards host attestation", async () => {
    let captured: any;
    const deps = dependencies();
    deps.upstream = {
      start: async (upstreamRequest) => {
        captured = upstreamRequest;
        return upstreamSse([{ type: "response.completed", response: { status: "completed" } }]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "x-prompt-cache-key": "explicit-cache-key",
        "x-cursor-conversation-id": "cursor-thread-1",
        "x-codex-turn-metadata": JSON.stringify({ thread_id: "metadata-header-thread" }),
        "x-oai-attestation": "host-issued",
      },
      body: JSON.stringify({
        user: "shared-user",
        client_metadata: { thread_id: "metadata-thread" },
        input: [{ role: "user", content: "hi" }],
      }),
    }));
    await response.text();
    expect(captured.promptCacheKey).toBe("explicit-cache-key");
    expect(captured.attestation).toBe("host-issued");
  });

  test("drops an oversized host attestation", async () => {
    let captured: any;
    const deps = dependencies();
    deps.upstream = {
      start: async (upstreamRequest) => {
        captured = upstreamRequest;
        return upstreamSse([{ type: "response.completed", response: { status: "completed" } }]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      headers: { "x-oai-attestation": "x".repeat(64 * 1024 + 1) },
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }] }),
    }));
    await response.text();
    expect(captured.attestation).toBeNull();
  });

  test("keeps non-ASCII body thread identities stable after cache-key normalization", async () => {
    const keys: string[] = [];
    const deps = dependencies();
    deps.upstream = {
      start: async (upstreamRequest) => {
        keys.push(upstreamRequest.promptCacheKey);
        return upstreamSse([{ type: "response.completed", response: { status: "completed" } }]);
      },
    };
    const handler = createRequestHandler(deps);
    const body = JSON.stringify({ client_metadata: { thread_id: "线程" }, input: [{ role: "user", content: "hi" }] });
    await (await handler(request("/v1/chat/completions", { method: "POST", body }))).text();
    await (await handler(request("/v1/chat/completions", { method: "POST", body }))).text();
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).not.toBe("线程");
  });

  test("returns typed status and Retry-After when upstream retries are exhausted", async () => {
    const deps = dependencies();
    deps.upstream = {
      start: async () => { throw new AppError("limited", 429, "rate_limit_error", "rate_limit_exceeded", 3_500, true); },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("4");
    expect((await response.json() as any).error.type).toBe("rate_limit_error");
  });

  test("cancels the upstream stream when the Chat client disconnects", async () => {
    let cancelled = false;
    const deps = dependencies(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{}}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel("client disconnected");
    await Bun.sleep(0);
    expect(cancelled).toBeTrue();
  });

  test("returns a real Chat Completion for non-streaming callers", async () => {
    const response = await createRequestHandler(dependencies())(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: false }),
    }));
    const body = await response.json() as any;
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.content).toBe("hello");
    expect(body.usage).toEqual({ prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 });
  });

  test("preserves reasoning and sticky routing across a complete tool loop", async () => {
    const requests: any[] = [];
    const deps = dependencies();
    deps.upstream = {
      start: async (upstreamRequest) => {
        requests.push(upstreamRequest);
        if (requests.length === 1) {
          return new Response([
            { type: "response.output_item.done", output_index: 0, item: reasoningItem(1) },
            {
              type: "response.output_item.done",
              output_index: 1,
              item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
            },
            { type: "response.completed", response: { status: "completed", output: [] } },
          ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
            status: 200,
            headers: { "content-type": "text/event-stream", "x-codex-turn-state": "sticky-1" },
          });
        }
        if (requests.length === 2) {
          return upstreamSse([
            { type: "response.output_item.done", output_index: 0, item: reasoningItem(2) },
            {
              type: "response.output_item.done",
              output_index: 1,
              item: { type: "message", id: "msg_2", role: "assistant", content: [{ type: "output_text", text: "done" }] },
            },
            { type: "response.completed", response: { status: "completed", output: [] } },
          ]);
        }
        return upstreamSse([
          { type: "response.output_text.delta", item_id: "msg_3", delta: "continued" },
          { type: "response.completed", response: { status: "completed", output: [] } },
        ]);
      },
    };
    const handler = createRequestHandler(deps);
    const first = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-gpt-5.5",
        user: "conversation",
        messages: [{ role: "user", content: "inspect" }],
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
        stream: true,
      }),
    }));
    await first.text();

    const second = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-gpt-5.5",
        user: "conversation",
        messages: [
          { role: "user", content: "inspect" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
          { role: "tool", tool_call_id: "call_1", content: "contents" },
        ],
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
        stream: true,
      }),
    }));
    await second.text();
    expect(requests[1].turnState).toBe("sticky-1");
    expect(requests[1].body.input.map((item: any) => item.type)).toEqual([
      "message", "reasoning", "function_call", "function_call_output",
    ]);

    const third = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-gpt-5.5",
        user: "conversation",
        messages: [
          { role: "user", content: "inspect" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
          { role: "tool", tool_call_id: "call_1", content: "contents" },
          { role: "assistant", content: "done" },
          { role: "user", content: "continue" },
        ],
        tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
        stream: true,
      }),
    }));
    await third.text();
    expect(requests[2].turnState).toBeNull();
    expect(requests[2].body.input.map((item: any) => item.type)).toEqual([
      "message", "reasoning", "function_call", "function_call_output", "reasoning", "message", "message",
    ]);
  });
});

function reasoningItem(seed: number): Record<string, unknown> {
  const bytes = Buffer.alloc(73);
  bytes[0] = 0x80;
  bytes[20] = seed;
  return {
    type: "reasoning",
    id: `rs_${seed}`,
    encrypted_content: bytes.toString("base64url"),
    summary: [{ type: "summary_text", text: `step ${seed}` }],
  };
}
