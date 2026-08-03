import { describe, expect, test } from "bun:test";
import { ConversationStateStore } from "../src/conversation-state.ts";
import { AppError } from "../src/errors.ts";
import { createRequestHandler, streamRetryDelayMs } from "../src/server.ts";
import type { ResponseTelemetry } from "../src/types.ts";
import { codexTestServerDependencies, type CodexTestServerDependencies } from "./provider-test-helpers.ts";

function upstreamSse(events: Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function successfulSse(text = "ok"): Response {
  return upstreamSse([
    { type: "response.output_text.delta", item_id: "m1", delta: text },
    { type: "response.completed", response: { status: "completed" } },
  ]);
}

function dependencies(responseFactory = () => upstreamSse([
  { type: "response.output_text.delta", item_id: "m1", delta: "hello" },
  { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 1 } } },
]), options: { state?: ConversationStateStore; nativeWebSearch?: boolean } = {}): Promise<CodexTestServerDependencies> {
  return codexTestServerDependencies(responseFactory, options);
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
    const handler = createRequestHandler(await dependencies());
    const health = await handler(new Request("http://127.0.0.1/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", instance_nonce: "test-instance", build_id: "test-build" });
    expect((await handler(new Request("http://127.0.0.1/v1/models"))).status).toBe(401);
    expect((await handler(request("/settings"))).status).toBe(404);
  });

  test("authenticates model discovery", async () => {
    const response = await createRequestHandler(await dependencies())(request("/v1/models"));
    expect(response.status).toBe(200);
    expect((await response.json() as any).data.map((model: any) => model.id)).toEqual([
      "ccl-gpt-5.6-sol-max",
    ]);
  });

  test("rejects oversized request structures before normalization or retention", async () => {
    let upstreamCalls = 0;
    const deps = await dependencies();
    deps.testTransport = {
      start: async () => {
        upstreamCalls += 1;
        return successfulSse();
      },
    };
    const handler = createRequestHandler(deps);
    let nested: unknown = "value";
    for (let index = 0; index < 33; index += 1) nested = { nested };
    const cases: Array<{ body: Record<string, unknown>; code: string }> = [
      { body: { input: Array.from({ length: 2_049 }, () => ({})) }, code: "input_limit_exceeded" },
      { body: { messages: Array.from({ length: 2_049 }, () => ({ role: "user", content: "x" })) }, code: "messages_limit_exceeded" },
      {
        body: {
          messages: [{ role: "user", content: "x" }],
          tools: Array.from({ length: 257 }, (_, index) => ({ type: "function", function: { name: `tool_${index}` } })),
        },
        code: "tools_limit_exceeded",
      },
      { body: { messages: [{ role: "user", content: nested }] }, code: "request_nesting_too_deep" },
      {
        body: {
          input: [{ type: "message", role: "assistant", response_items: Array.from({ length: 4_096 }, () => ({})) }],
        },
        code: "request_history_limit_exceeded",
      },
      {
        body: { prompt_cache_key: "x".repeat(4 * 1024 + 1), messages: [{ role: "user", content: "x" }] },
        code: "conversation_identity_too_large",
      },
    ];
    for (const entry of cases) {
      const response = await handler(request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify(entry.body),
      }));
      expect(response.status).toBe(400);
      expect((await response.json() as any).error.code).toBe(entry.code);
    }
    expect(upstreamCalls).toBe(0);
  });

  test("limits concurrent requests for one conversation", async () => {
    let started = 0;
    let resolveStarted!: () => void;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { resolveStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deps = await dependencies();
    deps.testTransport = {
      start: async () => {
        started += 1;
        if (started === 4) resolveStarted();
        await gate;
        return successfulSse();
      },
    };
    const handler = createRequestHandler(deps);
    const pending = Array.from({ length: 4 }, () => handler(request("/v1/chat/completions", {
      method: "POST",
      headers: { "x-prompt-cache-key": "shared" },
      body: JSON.stringify({ messages: [{ role: "user", content: "x" }], stream: false }),
    })));
    await allStarted;
    const rejected = await handler(request("/v1/chat/completions", {
      method: "POST",
      headers: { "x-prompt-cache-key": "shared" },
      body: JSON.stringify({ messages: [{ role: "user", content: "x" }], stream: false }),
    }));
    expect(rejected.status).toBe(429);
    expect((await rejected.json() as any).error.code).toBe("conversation_in_flight_limit_exceeded");
    release();
    expect((await Promise.all(pending)).every((response) => response.status === 200)).toBeTrue();
  });

  test("limits global concurrent authenticated requests", async () => {
    let started = 0;
    let resolveStarted!: () => void;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { resolveStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deps = await dependencies();
    deps.testTransport = {
      start: async () => {
        started += 1;
        if (started === 32) resolveStarted();
        await gate;
        return successfulSse();
      },
    };
    const handler = createRequestHandler(deps);
    const pending = Array.from({ length: 32 }, (_, index) => handler(request("/v1/chat/completions", {
      method: "POST",
      headers: { "x-prompt-cache-key": `conversation-${index}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "x" }], stream: false }),
    })));
    await allStarted;
    const rejected = await handler(request("/v1/chat/completions", {
      method: "POST",
      headers: { "x-prompt-cache-key": "overflow" },
      body: JSON.stringify({ messages: [{ role: "user", content: "x" }], stream: false }),
    }));
    expect(rejected.status).toBe(429);
    expect((await rejected.json() as any).error.code).toBe("global_in_flight_limit_exceeded");
    release();
    expect((await Promise.all(pending)).every((response) => response.status === 200)).toBeTrue();
  });

  test("reports and releases the global in-flight gauge on every request exit path", async () => {
    const invalidCounts: number[] = [];
    const invalidDeps = await dependencies();
    invalidDeps.onInFlightChange = (count) => invalidCounts.push(count);
    const invalid = await createRequestHandler(invalidDeps)(request("/v1/chat/completions", {
      method: "POST",
      body: "{",
    }));
    expect(invalid.status).toBe(400);
    expect(invalidCounts).toEqual([1, 0]);

    const failureCounts: number[] = [];
    const failureDeps = await dependencies();
    failureDeps.onInFlightChange = (count) => failureCounts.push(count);
    failureDeps.testTransport = {
      start: async () => { throw new AppError("upstream unavailable", 503, "upstream_error"); },
    };
    const failed = await createRequestHandler(failureDeps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: false }),
    }));
    expect(failed.status).toBe(503);
    expect(failureCounts).toEqual([1, 0]);

    const nonStreamingCounts: number[] = [];
    const nonStreamingDeps = await dependencies();
    nonStreamingDeps.onInFlightChange = (count) => nonStreamingCounts.push(count);
    const completed = await createRequestHandler(nonStreamingDeps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: false }),
    }));
    expect(completed.status).toBe(200);
    expect(nonStreamingCounts).toEqual([1, 0]);

    const counts: number[] = [];
    const deps = await dependencies();
    deps.onInFlightChange = (count) => counts.push(count);
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-gpt-5.6-sol-max",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    }));
    expect(counts).toEqual([1]);
    await response.text();
    expect(counts).toEqual([1, 0]);

    const cancelledCounts: number[] = [];
    const cancelledDeps = await dependencies();
    cancelledDeps.onInFlightChange = (count) => cancelledCounts.push(count);
    const cancelled = await createRequestHandler(cancelledDeps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: true }),
    }));
    expect(cancelledCounts).toEqual([1]);
    await cancelled.body!.cancel("client disconnected");
    expect(cancelledCounts).toEqual([1, 0]);
  });

  test("forces hidden base-model requests to max and rejects every other model", async () => {
    const bodies: any[] = [];
    const deps = await dependencies();
    deps.testTransport = {
      start: async (upstreamRequest) => {
        bodies.push(structuredClone(upstreamRequest.body));
        return successfulSse();
      },
    };
    const handler = createRequestHandler(deps);
    const accepted = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-gpt-5.6-sol",
        input: [{ role: "user", content: "hi" }],
        stream: false,
      }),
    }));
    expect(accepted.status).toBe(200);
    expect(bodies[0].model).toBe("gpt-5.6-sol");
    expect(bodies[0].reasoning.effort).toBe("max");
    expect((await accepted.json() as any).model).toBe("ccl-gpt-5.6-sol-max");

    const rejected = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-gpt-5.6-sol-high",
        input: [{ role: "user", content: "hi" }],
        stream: false,
      }),
    }));
    expect(rejected.status).toBe(400);
    expect((await rejected.json() as any).error.code).toBe("model_not_found");
    expect(bodies).toHaveLength(1);
  });

  test("streams mapped Chat chunks and a terminal marker", async () => {
    const response = await createRequestHandler(await dependencies())(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-gpt-5.6-sol", input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(text).toContain('"content":"hello"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"error"');
  });

  test("reports safe real-response cache, reasoning, tool, and transport telemetry", async () => {
    const snapshots: any[] = [];
    const upstreamBodies: any[] = [];
    const deps = await dependencies();
    deps.onResponse = (snapshot) => snapshots.push(snapshot);
    deps.testTransport = {
      start: async (upstreamRequest) => {
        upstreamBodies.push(structuredClone(upstreamRequest.body));
        upstreamRequest.onDiagnostics?.({
          transport: "websocket",
          cacheMode: "key-only",
          cacheFallback: false,
          responsesLiteHeader: false,
          turnStateReused: false,
          previousResponseReused: true,
          websocketContinuation: "reused",
          httpFallbackReason: null,
        });
        upstreamRequest.onTurnState?.("opaque-turn-state");
        return upstreamSse([
          { type: "response.output_item.done", output_index: 0, item: reasoningItem(7) },
          {
            type: "response.output_item.done",
            output_index: 1,
            item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
          },
          {
            type: "response.output_item.done",
            output_index: 2,
            item: { type: "web_search_call", id: "ws_1", status: "completed" },
          },
          {
            type: "response.output_text.annotation.added",
            annotation: {
              type: "url_citation",
              url: "https://example.com/source",
              title: "Source",
              start_index: 0,
              end_index: 4,
            },
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [],
              usage: {
                input_tokens: 100,
                output_tokens: 20,
                input_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
                output_tokens_details: { reasoning_tokens: 12 },
              },
            },
          },
        ]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        input: [{ role: "user", content: "inspect" }],
        tools: [
          { type: "function", name: "read_file", parameters: { type: "object" } },
          { type: "function", name: "WebSearch", parameters: { type: "object" } },
        ],
        stream: true,
      }),
    }));
    await response.text();
    expect(upstreamBodies[0].tools).toEqual([
      { type: "web_search", external_web_access: true },
      { type: "function", name: "read_file", parameters: { type: "object" } },
    ]);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      model: "ccl-gpt-5.6-sol-max",
      upstreamModel: "gpt-5.6-sol",
      reasoningEffort: "max",
      transport: "websocket",
      previousResponseReused: true,
      websocketContinuation: "reused",
      cacheMode: "key-only",
      cacheFallback: false,
      turnStateReused: false,
      turnStateReceived: true,
      replayedReasoningItems: 0,
      clientToolResults: 0,
      nativeWebSearchAvailable: true,
      nativeWebSearchInjected: true,
      nativeWebSearchFallback: false,
      suppressedClientWebSearchTools: 1,
      usage: {
        prompt_tokens: 100,
        prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
        completion_tokens_details: { reasoning_tokens: 12 },
      },
      output: {
        items: 3,
        clientToolCalls: 1,
        webSearchCalls: 1,
        urlCitations: 1,
        reasoningItems: 1,
        encryptedReasoningItems: 1,
        reasoningSummaries: 1,
      },
    });
    expect(snapshots[0].firstOutputMs).toBeNumber();
    expect(snapshots[0].elapsedMs).toBeGreaterThanOrEqual(snapshots[0].firstOutputMs);
    expect(JSON.stringify(snapshots[0])).not.toContain("opaque-turn-state");
  });

  test("reports truncated upstream streams as errors", async () => {
    const response = await createRequestHandler(await dependencies(() => upstreamSse([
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
    const snapshots: ResponseTelemetry[] = [];
    const deps = await dependencies();
    deps.onResponse = (snapshot) => snapshots.push(snapshot);
    deps.testTransport = {
      start: async (upstreamRequest) => {
        calls += 1;
        upstreamRequest.onAttempt?.({
          attempt: 1,
          transport: "http",
          credentialPosition: null,
          startedMs: 0,
          elapsedMs: 1,
          status: 200,
          outcome: "succeeded",
          retryAfterMs: null,
        });
        return calls === 1
          ? upstreamSse([{ type: "response.failed", response: { error: { status: 503, code: "server_overloaded", message: "busy", retry_after_ms: 0 } } }])
          : upstreamSse([
            { type: "response.output_text.delta", item_id: "m1", delta: "recovered" },
            { type: "response.completed", response: { status: "completed" } },
          ]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(calls).toBe(2);
    expect(text).toContain("recovered");
    expect(text).not.toContain('"error"');
    expect(snapshots[0]!.upstreamAttempts).toMatchObject([
      { attempt: 1, status: 503, outcome: "retryable_error" },
      { attempt: 2, status: 200, outcome: "succeeded" },
    ]);
  });

  test("retries an outputless completed response with fresh routing", async () => {
    let calls = 0;
    const turnStates: Array<string | null | undefined> = [];
    const deps = await dependencies();
    deps.testTransport = {
      start: async (upstreamRequest) => {
        calls += 1;
        turnStates.push(upstreamRequest.turnState);
        if (calls === 1) {
          upstreamRequest.onTurnState?.("empty-state");
          return upstreamSse([{ type: "response.completed", response: { status: "completed", output: [] } }]);
        }
        return upstreamSse([
          { type: "response.output_text.delta", item_id: "m1", delta: "recovered" },
          { type: "response.completed", response: { status: "completed" } },
        ]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(calls).toBe(2);
    expect(turnStates).toEqual([null, null]);
    expect(text).toContain("recovered");
    expect(text).not.toContain('"error"');
  });

  test("bounds repeated outputless completions to one retry", async () => {
    let calls = 0;
    const deps = await dependencies(() => {
      calls += 1;
      return upstreamSse([{ type: "response.completed", response: { status: "completed", output: [] } }]);
    });
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(calls).toBe(2);
    expect(text).toContain('"code":"empty_response"');
  });

  test("recovers from the known Lite search rejection without disabling later requests", async () => {
    const requests: any[] = [];
    const deps = await dependencies();
    deps.testModels[0]!.useResponsesLite = true;
    deps.testTransport = {
      start: async (upstreamRequest) => {
        requests.push({
          body: structuredClone(upstreamRequest.body),
          sendResponsesLiteHeader: upstreamRequest.sendResponsesLiteHeader,
        });
        if (upstreamRequest.body.tools) {
          throw new AppError(
            "unsupported_value: additional_tools cannot be combined with hosted web_search on Responses Lite",
            400,
            "invalid_request_error",
          );
        }
        return successfulSse();
      },
    };
    const handler = createRequestHandler(deps);
    for (const content of ["first", "second"]) {
      const response = await handler(request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "ccl-gpt-5.6-sol-max",
          input: [{ role: "user", content }],
          stream: false,
        }),
      }));
      expect(response.status).toBe(200);
    }
    expect(requests).toHaveLength(4);
    expect(requests[0].body.tools).toEqual([{ type: "web_search", external_web_access: true }]);
    expect(requests[0].sendResponsesLiteHeader).toBeFalse();
    expect(requests[1].body.tools).toBeUndefined();
    expect(requests[1].sendResponsesLiteHeader).toBeTrue();
    expect(requests[2].body.tools).toEqual([{ type: "web_search", external_web_access: true }]);
    expect(requests[2].sendResponsesLiteHeader).toBeFalse();
    expect(requests[3].body.tools).toBeUndefined();
    expect(requests[3].sendResponsesLiteHeader).toBeTrue();
  });

  test("recovers from the known Lite search rejection delivered over the event stream", async () => {
    const requests: any[] = [];
    const deps = await dependencies();
    deps.testModels[0]!.useResponsesLite = true;
    deps.testTransport = {
      start: async (upstreamRequest) => {
        requests.push({
          body: structuredClone(upstreamRequest.body),
          sendResponsesLiteHeader: upstreamRequest.sendResponsesLiteHeader,
        });
        return requests.length === 1
          ? upstreamSse([{
            type: "response.failed",
            response: {
              error: {
                status: 400,
                code: "unsupported_value",
                message: "X-OpenAI-Internal-Codex-Responses-Lite only supports function tools",
              },
            },
          }])
          : upstreamSse([
            { type: "response.output_text.delta", item_id: "m1", delta: "recovered" },
            { type: "response.completed", response: { status: "completed" } },
          ]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-gpt-5.6-sol-max", input: [{ role: "user", content: "search" }], stream: true }),
    }));
    const text = await response.text();
    expect(requests).toHaveLength(2);
    expect(requests[0].sendResponsesLiteHeader).toBeFalse();
    expect(requests[1].body.tools).toBeUndefined();
    expect(requests[1].sendResponsesLiteHeader).toBeTrue();
    expect(text).toContain("recovered");
    expect(text).not.toContain('"error"');
  });

  test("does not remove explicit search or retry unrelated Lite 400s", async () => {
    for (const body of [
      {
        model: "ccl-gpt-5.6-sol-max",
        input: [{ role: "user", content: "search" }],
        tools: [{ type: "web_search", search_context_size: "high" }],
      },
      {
        model: "ccl-gpt-5.6-sol-max",
        input: [{ role: "user", content: "search" }],
        error: "Responses Lite does not support temperature",
      },
    ]) {
      let calls = 0;
      const deps = await dependencies();
      deps.testModels[0]!.useResponsesLite = true;
      deps.testTransport = {
        start: async () => {
          calls += 1;
          throw new AppError(
            body.tools ? "additional_tools cannot be combined with hosted web_search" : body.error,
            400,
            "invalid_request_error",
          );
        },
      };
      const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ ...body, error: undefined, stream: false }),
      }));
      expect(response.status).toBe(400);
      expect(calls).toBe(1);
    }
  });

  test("search fallback clears only sticky routing state", async () => {
    const state = new ConversationStateStore();
    let clearedReplay = 0;
    let clearedTurnState = 0;
    state.clear = () => { clearedReplay += 1; };
    state.clearTurnState = () => { clearedTurnState += 1; };
    let calls = 0;
    const deps = await dependencies(undefined, { state });
    deps.testModels[0]!.useResponsesLite = true;
    deps.testTransport = {
      start: async () => {
        calls += 1;
        if (calls === 1) {
          throw new AppError(
            "unsupported_value: additional_tools cannot be combined with hosted web_search on Responses Lite",
            400,
            "invalid_request_error",
          );
        }
        return successfulSse();
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ccl-gpt-5.6-sol-max", input: [{ role: "user", content: "search" }], stream: false }),
    }));
    expect(response.status).toBe(200);
    expect(clearedTurnState).toBe(1);
    expect(clearedReplay).toBe(0);
  });

  test("the native-search kill switch preserves explicit client search", async () => {
    const bodies: any[] = [];
    const deps = await dependencies(undefined, { nativeWebSearch: false });
    deps.testTransport = {
      start: async (upstreamRequest) => {
        bodies.push(structuredClone(upstreamRequest.body));
        return successfulSse();
      },
    };
    const handler = createRequestHandler(deps);
    for (const tools of [undefined, [{ type: "web_search", search_context_size: "high" }]]) {
      const response = await handler(request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model: "ccl-gpt-5.6-sol-max",
          input: [{ role: "user", content: "search" }],
          ...(tools ? { tools } : {}),
          stream: false,
        }),
      }));
      expect(response.status).toBe(200);
    }
    expect(bodies[0].tools).toBeUndefined();
    expect(bodies[1].tools).toEqual([{ type: "web_search", search_context_size: "high" }]);
  });

  test("repairs streamed invalid reasoning and clears sticky state before retry", async () => {
    const requests: any[] = [];
    const deps = await dependencies();
    deps.testTransport = {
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
    const deps = await dependencies(() => {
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

  test("marks Codex unready after a durable streamed auth rejection", async () => {
    const deps = await dependencies(() => upstreamSse([
      { type: "response.output_text.delta", item_id: "m1", delta: "partial" },
      {
        type: "response.failed",
        response: { error: { status: 401, code: "invalid_token", message: "Unauthorized" } },
      },
    ]));
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(text).toContain("partial");
    expect(text).toContain("invalid_token");
    expect(deps.registry.summaries()[0]).toMatchObject({
      ready: false,
      reasonCode: "codex_auth_rejected",
    });
  });

  test("threads websocket quota into diagnostics and the final streamed 429", async () => {
    const observed: any[] = [];
    const now = Date.now();
    const snapshot = {
      limitName: "codex",
      primary: { usedPercent: 94, windowMinutes: 300, resetsAt: Math.floor(now / 1_000) + 3_600 },
      observedAt: now,
    };
    const deps = await dependencies();
    deps.onRateLimits = (value) => observed.push(value);
    deps.testTransport = {
      start: async () => {
        return upstreamSse([
          {
            type: "codex.rate_limits",
            limit_name: snapshot.limitName,
            rate_limits: {
              primary: {
                used_percent: snapshot.primary.usedPercent,
                window_minutes: snapshot.primary.windowMinutes,
                reset_at: snapshot.primary.resetsAt,
              },
            },
          },
          { type: "response.output_text.delta", item_id: "m1", delta: "partial" },
          {
            type: "response.failed",
            response: { error: { status: 429, code: "rate_limit_exceeded", message: "usage limit reached" } },
          },
        ]);
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const text = await response.text();
    expect(observed).toHaveLength(1);
    expect(observed[0].limitName).toBe("codex");
    expect(observed[0].primary).toEqual(snapshot.primary);
    expect(observed[0].observedAt).toBeGreaterThanOrEqual(now);
    expect(text).toContain("partial");
    expect(text).toContain("usage limit reached (codex primary limit 94% used, resets ");
  });

  test("ignores an out-of-order request quota snapshot", async () => {
    const observed: any[] = [];
    const deps = await dependencies();
    deps.onRateLimits = (value) => observed.push(value);
    deps.testTransport = {
      start: async (upstreamRequest) => {
        const latest = {
          limitName: "codex",
          primary: { usedPercent: 50, windowMinutes: 300, resetsAt: 1_800_000_000 },
          observedAt: 2_000,
        };
        upstreamRequest.onRateLimits?.(latest);
        upstreamRequest.onRateLimits?.({ ...latest, observedAt: 1_000 });
        return successfulSse();
      },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "x" }], stream: false }),
    }));
    expect(response.status).toBe(200);
    expect(observed).toHaveLength(1);
    expect(observed[0].observedAt).toBe(2_000);
  });

  test("prioritizes explicit cache identity and forwards host attestation", async () => {
    let captured: any;
    const deps = await dependencies();
    deps.testTransport = {
      start: async (upstreamRequest) => {
        captured = upstreamRequest;
        return successfulSse();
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

  test("ignores primitive turn metadata in headers and request bodies", async () => {
    const deps = await dependencies();
    const handler = createRequestHandler(deps);
    const headerResponse = await handler(request("/v1/chat/completions", {
      method: "POST",
      headers: { "x-codex-turn-metadata": "null" },
      body: JSON.stringify({ input: [{ role: "user", content: "header" }], stream: false }),
    }));
    expect(headerResponse.status).toBe(200);
    await headerResponse.text();

    const bodyResponse = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        client_metadata: { "x-codex-turn-metadata": "[]" },
        input: [{ role: "user", content: "body" }],
        stream: false,
      }),
    }));
    expect(bodyResponse.status).toBe(200);
    await bodyResponse.text();
  });

  test("drops an oversized host attestation", async () => {
    let captured: any;
    const deps = await dependencies();
    deps.testTransport = {
      start: async (upstreamRequest) => {
        captured = upstreamRequest;
        return successfulSse();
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
    const deps = await dependencies();
    deps.testTransport = {
      start: async (upstreamRequest) => {
        keys.push(upstreamRequest.promptCacheKey);
        return successfulSse();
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
    const deps = await dependencies();
    const snapshots: ResponseTelemetry[] = [];
    deps.onResponse = (snapshot) => snapshots.push(snapshot);
    deps.testTransport = {
      start: async () => { throw new AppError("limited", 429, "rate_limit_error", "rate_limit_exceeded", 3_500, true); },
    };
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("4");
    expect((await response.json() as any).error.type).toBe("rate_limit_error");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      terminalOutcome: "upstream_error",
      status: 429,
      errorCode: "rate_limit_exceeded",
      usage: null,
    });
  });

  test("cancels the upstream stream when the Chat client disconnects", async () => {
    let cancelled = false;
    const snapshots: ResponseTelemetry[] = [];
    const deps = await dependencies(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{}}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    deps.onResponse = (snapshot) => snapshots.push(snapshot);
    const response = await createRequestHandler(deps)(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ input: [{ role: "user", content: "hi" }], stream: true }),
    }));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel("client disconnected");
    await Bun.sleep(0);
    expect(cancelled).toBeTrue();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      terminalOutcome: "client_aborted",
      errorCode: "client_aborted",
      usage: null,
    });
  });

  test("returns a real Chat Completion for non-streaming callers", async () => {
    const response = await createRequestHandler(await dependencies())(request("/v1/chat/completions", {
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
    const snapshots: any[] = [];
    const deps = await dependencies();
    deps.onResponse = (snapshot) => snapshots.push(snapshot);
    deps.testTransport = {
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
        model: "ccl-gpt-5.6-sol-max",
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
        model: "ccl-gpt-5.6-sol-max",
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
    expect(snapshots[1]).toMatchObject({ replayedReasoningItems: 1, clientToolResults: 1 });

    const third = await handler(request("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "ccl-gpt-5.6-sol-max",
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
    expect(snapshots[2]).toMatchObject({ replayedReasoningItems: 2, clientToolResults: 0 });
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
