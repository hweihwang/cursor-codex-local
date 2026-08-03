import { describe, expect, test } from "bun:test";
import { ClinePassClient } from "../src/clinepass.ts";
import { Logger } from "../src/log.ts";
import { OpenAIResponsesUpstream } from "../src/openai-responses.ts";
import { parseProvidersConfig } from "../src/provider-config.ts";
import { ProviderRegistry } from "../src/provider-registry.ts";
import { createRequestHandler, type ServerDependencies } from "../src/server.ts";
import { TEST_CODEX_MODEL } from "./provider-test-helpers.ts";

const id = (digit: number) => `00000000-0000-4000-8000-${String(digit).padStart(12, "0")}`;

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

function sse(events: Record<string, unknown>[], additionalHeaders: HeadersInit = {}): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", ...Object.fromEntries(new Headers(additionalHeaders)) },
  });
}

function deps(registry: ProviderRegistry, onResponse?: ServerDependencies["onResponse"]): ServerDependencies {
  return {
    config: {
      host: "127.0.0.1", port: 0, tunnel: false, defaultModel: "", defaultReasoningEffort: null,
      nativeWebSearch: false, verbose: false,
    },
    buildId: "build",
    proxyKey: "proxy-secret",
    installationId: id(99),
    instanceNonce: "instance",
    registry,
    logger: new Logger(false),
    ...(onResponse ? { onResponse } : {}),
  };
}

function request(body: Record<string, unknown>, additionalHeaders: HeadersInit = {}): Request {
  return new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer proxy-secret", "content-type": "application/json", ...Object.fromEntries(new Headers(additionalHeaders)) },
    body: JSON.stringify(body),
  });
}

describe("provider-routed HTTP boundary", () => {
  test("routes standard Responses by exact alias and replays encrypted reasoning without Codex metadata", async () => {
    const upstreamBodies: Record<string, unknown>[] = [];
    const upstreamHeaders: Headers[] = [];
    const telemetry: Array<Record<string, unknown>> = [];
    let calls = 0;
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "responses-model",
      providers: [{
        id: id(1), name: "Responses", type: "openai_responses", baseUrl: "https://responses.example/v1",
        credentials: [{ id: id(11), label: "Primary", source: "project_keychain" }],
        models: [{ alias: "responses-model", upstreamModel: "gpt-upstream" }],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async () => "upstream-secret",
      createResponsesUpstream: (baseUrl, pool) => new OpenAIResponsesUpstream({
        baseUrl,
        pool,
        fetchImpl: (async (_input, init) => {
          calls += 1;
          upstreamBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          upstreamHeaders.push(new Headers(init?.headers));
          return calls === 1
            ? sse([
              { type: "response.output_item.done", output_index: 0, item: reasoningItem(1) },
              { type: "response.output_item.done", output_index: 1, item: {
                type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "{}",
              } },
              { type: "response.completed", response: { status: "completed", output: [] } },
            ], { "x-codex-turn-state": "must-not-be-captured" })
            : sse([
              { type: "response.output_text.delta", item_id: "m2", delta: "done" },
              { type: "response.completed", response: { status: "completed", output: [] } },
            ], { "x-codex-turn-state": "must-not-be-captured" });
        }) as typeof fetch,
      }),
    });
    const handler = createRequestHandler(deps(registry, (snapshot) => telemetry.push(snapshot as unknown as Record<string, unknown>)));
    const first = await handler(request({
      model: "responses-model",
      user: "conversation",
      messages: [{ role: "user", content: "inspect" }],
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
      stream: true,
    }));
    await first.text();
    const second = await handler(request({
      user: "conversation",
      messages: [
        { role: "user", content: "inspect" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "contents" },
      ],
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
      stream: true,
    }));
    await second.text();
    expect(upstreamBodies[0]!.model).toBe("gpt-upstream");
    expect(upstreamBodies[0]!.client_metadata).toBeUndefined();
    expect((upstreamBodies[1]!.input as Array<{ type: string }>).map((item) => item.type)).toEqual([
      "message", "reasoning", "function_call", "function_call_output",
    ]);
    expect([...upstreamHeaders[0]!.keys()].sort()).toEqual(["accept", "authorization", "content-type"]);
    expect(telemetry[1]).toMatchObject({
      providerId: id(1), providerType: "openai_responses", replayedReasoningItems: 1, turnStateReceived: false,
    });

    const unknown = await handler(request({ model: "gpt-upstream", messages: [{ role: "user", content: "no" }] }));
    expect(unknown.status).toBe(400);
    expect((await unknown.json() as { error: { code: string } }).error.code).toBe("model_not_found");
    expect(calls).toBe(2);
  });

  test("keeps encrypted reasoning isolated between Responses providers sharing one upstream model", async () => {
    const bodies: Record<string, unknown>[][] = [[], []];
    let created = 0;
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "responses-a",
      providers: [
        {
          id: id(1), name: "A", type: "openai_responses", baseUrl: "https://shared.example/v1",
          credentials: [{ id: id(11), label: "A", source: "project_keychain" }],
          models: [{ alias: "responses-a", upstreamModel: "same-upstream" }],
        },
        {
          id: id(2), name: "B", type: "openai_responses", baseUrl: "https://shared.example/v1",
          credentials: [{ id: id(12), label: "B", source: "project_keychain" }],
          models: [{ alias: "responses-b", upstreamModel: "same-upstream" }],
        },
      ],
    });
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async (_providerId, credentialId) => `key-${credentialId}`,
      createResponsesUpstream: (baseUrl, pool) => {
        const providerIndex = created++;
        return new OpenAIResponsesUpstream({
          baseUrl,
          pool,
          fetchImpl: (async (_input, init) => {
            bodies[providerIndex]!.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            return providerIndex === 0
              ? sse([
                { type: "response.output_item.done", output_index: 0, item: reasoningItem(3) },
                { type: "response.output_item.done", output_index: 1, item: {
                  type: "function_call", id: "fc_3", call_id: "call_3", name: "read_file", arguments: "{}",
                } },
                { type: "response.completed", response: { status: "completed", output: [] } },
              ])
              : sse([
                { type: "response.output_text.delta", item_id: "m3", delta: "isolated" },
                { type: "response.completed", response: { status: "completed", output: [] } },
              ]);
          }) as typeof fetch,
        });
      },
    });
    const handler = createRequestHandler(deps(registry));
    const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }];
    await (await handler(request({
      model: "responses-a",
      user: "shared-conversation",
      messages: [{ role: "user", content: "inspect" }],
      tools,
      stream: true,
    }))).text();
    await (await handler(request({
      model: "responses-b",
      user: "shared-conversation",
      messages: [
        { role: "user", content: "inspect" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_3", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_3", content: "contents" },
      ],
      tools,
      stream: true,
    }))).text();
    expect((bodies[1]![0]!.input as Array<{ type: string }>).map((item) => item.type)).toEqual([
      "message", "function_call", "function_call_output",
    ]);
  });

  test("round-robins anonymous Responses HTTP requests without changing their generated cache keys", async () => {
    const keys: string[] = [];
    const cacheKeys: string[] = [];
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "responses-model",
      providers: [{
        id: id(1), name: "Responses", type: "openai_responses", baseUrl: "https://responses.example/v1",
        credentials: [
          { id: id(11), label: "One", source: "project_keychain" },
          { id: id(12), label: "Two", source: "project_keychain" },
        ],
        models: [{ alias: "responses-model", upstreamModel: "gpt-upstream" }],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async (_providerId, credentialId) => credentialId === id(11) ? "key-one" : "key-two",
      createResponsesUpstream: (baseUrl, pool) => new OpenAIResponsesUpstream({
        baseUrl,
        pool,
        fetchImpl: (async (_input, init) => {
          keys.push(new Headers(init?.headers).get("authorization")!.slice(7));
          cacheKeys.push((JSON.parse(String(init?.body)) as { prompt_cache_key: string }).prompt_cache_key);
          return sse([
            { type: "response.output_text.delta", item_id: "message", delta: "ok" },
            { type: "response.completed", response: { status: "completed", output: [] } },
          ]);
        }) as typeof fetch,
      }),
    });
    const handler = createRequestHandler(deps(registry));
    for (let index = 0; index < 4; index += 1) {
      const response = await handler(request({ messages: [{ role: "user", content: "anonymous" }] }));
      expect(response.status).toBe(200);
      await response.json();
    }
    expect(keys).toEqual(["key-one", "key-two", "key-one", "key-two"]);
    expect(cacheKeys.every((key) => typeof key === "string" && key.length > 0)).toBeTrue();
  });

  test("shares the per-conversation admission limit across aliases from one provider", async () => {
    let started = 0;
    let resolveStarted!: () => void;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => { resolveStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "codex-a",
      providers: [{
        id: id(1), name: "Codex", type: "codex_subscription", codexHome: "/unused",
        experimental: { nativeWebSearch: false },
        models: [
          { alias: "codex-a", upstreamModel: TEST_CODEX_MODEL.slug },
          { alias: "codex-b", upstreamModel: TEST_CODEX_MODEL.slug },
        ],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      createCodexAuth: () => ({
        snapshot: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }),
      }) as never,
      loadCodexModels: async () => [structuredClone(TEST_CODEX_MODEL)],
      createCodexUpstream: () => ({
        start: async () => {
          started += 1;
          if (started === 4) resolveStarted();
          if (started <= 4) await gate;
          return sse([
            { type: "response.output_text.delta", item_id: "message", delta: "ok" },
            { type: "response.completed", response: { status: "completed", output: [] } },
          ]);
        },
      }),
    });
    const handler = createRequestHandler(deps(registry));
    const identity = { "x-prompt-cache-key": "shared-conversation" };
    const pending = Array.from({ length: 4 }, () => handler(request({
      model: "codex-a",
      messages: [{ role: "user", content: "hold" }],
      stream: false,
    }, identity)));
    await allStarted;
    const rejected = await handler(request({
      model: "codex-b",
      messages: [{ role: "user", content: "overflow" }],
      stream: false,
    }, identity));
    release();
    const completed = await Promise.all(pending);

    expect(rejected.status).toBe(429);
    expect((await rejected.json() as { error: { code: string } }).error.code).toBe("conversation_in_flight_limit_exceeded");
    expect(completed.every((response) => response.status === 200)).toBeTrue();
    expect(started).toBe(4);
  });

  test("repairs an initial generic Responses HTTP reasoning rejection once before output", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let calls = 0;
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "responses-model",
      providers: [{
        id: id(1), name: "Responses", type: "openai_responses", baseUrl: "https://responses.example/v1",
        credentials: [{ id: id(11), label: "Primary", source: "project_keychain" }],
        models: [{ alias: "responses-model", upstreamModel: "gpt-upstream" }],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async () => "upstream-secret",
      createResponsesUpstream: (baseUrl, pool) => new OpenAIResponsesUpstream({
        baseUrl,
        pool,
        fetchImpl: (async (_input, init) => {
          calls += 1;
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          if (calls === 1) {
            return sse([
              { type: "response.output_item.done", output_index: 0, item: reasoningItem(7) },
              { type: "response.output_item.done", output_index: 1, item: {
                type: "function_call", id: "fc_7", call_id: "call_7", name: "read_file", arguments: "{}",
              } },
              { type: "response.completed", response: { status: "completed", output: [] } },
            ]);
          }
          if (calls === 2) {
            return Response.json({ error: { code: "thinking_signature_invalid", message: "invalid reasoning signature" } }, { status: 400 });
          }
          return sse([
            { type: "response.output_text.delta", item_id: "m3", delta: "repaired" },
            { type: "response.completed", response: { status: "completed", output: [] } },
          ]);
        }) as typeof fetch,
      }),
    });
    const handler = createRequestHandler(deps(registry));
    const first = await handler(request({
      model: "responses-model",
      user: "conversation",
      messages: [{ role: "user", content: "inspect" }],
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
      stream: true,
    }));
    await first.text();
    const second = await handler(request({
      model: "responses-model",
      user: "conversation",
      messages: [
        { role: "user", content: "inspect" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_7", type: "function", function: { name: "read_file", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_7", content: "contents" },
      ],
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
      stream: false,
    }));
    expect(second.status).toBe(200);
    expect((await second.json() as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content).toBe("repaired");
    expect(calls).toBe(3);
    expect((bodies[1]!.input as Array<{ type: string }>).some((item) => item.type === "reasoning")).toBeTrue();
    expect((bodies[2]!.input as Array<{ type: string }>).some((item) => item.type === "reasoning")).toBeFalse();
  });

  test("standard Chat routing does not apply Kimi placeholders or effort remapping", async () => {
    let chatBody: Record<string, unknown> | null = null;
    const telemetry: Array<Record<string, unknown>> = [];
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "chat-model",
      providers: [{
        id: id(2), name: "Chat", type: "openai_chat_completions", baseUrl: "https://chat.example/v1",
        credentials: [{ id: id(12), label: "Primary", source: "project_keychain" }],
        models: [{ alias: "chat-model", upstreamModel: "vendor-chat" }],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async () => "chat-secret",
      createChatClient: (baseUrl, pool) => new ClinePassClient({
        baseUrl,
        pool,
        chatCompatibility: "standard",
        fetchImpl: (async (_input, init) => {
          chatBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return Response.json({
            id: "completion", object: "chat.completion", model: "vendor-chat",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          });
        }) as typeof fetch,
      }),
    });
    const response = await createRequestHandler(deps(registry, (snapshot) => telemetry.push(snapshot as unknown as Record<string, unknown>)))(request({
      model: "chat-model",
      reasoning: { effort: "max" },
      input: [
        { role: "user", content: [{ type: "input_text", text: "run" }] },
        { type: "function_call", call_id: "call_1", name: "tool", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "done" },
      ],
      tools: [{ type: "function", name: "tool", parameters: { type: "object" } }],
      stream: false,
    }));
    expect(response.status).toBe(200);
    expect(chatBody!.model).toBe("vendor-chat");
    expect(chatBody!.reasoning_effort).toBeUndefined();
    const assistant = (chatBody!.messages as Array<Record<string, unknown>>).find((message) => message.role === "assistant")!;
    expect(assistant.reasoning_content).toBeUndefined();
    expect((await response.json() as { model: string }).model).toBe("chat-model");
    expect(telemetry[0]).toMatchObject({
      providerId: id(2), providerType: "openai_chat_completions", transport: "http", clientToolResults: 1,
    });
  });
});
