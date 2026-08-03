import { describe, expect, test } from "bun:test";
import type { PublishedModel } from "../src/models.ts";
import { normalizeToolName } from "../src/protocol/ids.ts";
import { normalizeRequest } from "../src/protocol/request.ts";
import type { JsonObject } from "../src/types.ts";

const options = {
  installationId: "11111111-1111-4111-8111-111111111111",
  defaultModel: "ccl-gpt-5.5",
  defaultReasoningEffort: "high" as const,
  upstreamModel: "gpt-5.5",
};

const models: PublishedModel[] = [{
  slug: "gpt-current",
  publicId: "ccl-gpt-current",
  displayName: "GPT Current",
  defaultReasoningEffort: "low" as const,
  supportedReasoningEfforts: ["low", "medium", "max", "ultra"],
  useResponsesLite: true,
  supportsParallelToolCalls: true,
  supportsPriority: false,
  supportsWebSearch: false,
  inputModalities: ["text"],
  supportsImageDetailOriginal: false,
  supportsReasoningSummary: true,
  supportVerbosity: true,
  defaultVerbosity: "low",
}];

describe("request normalization", () => {
  test("generic Responses preserves Cursor search and explicit controls without fabricating Codex metadata", () => {
    const result = normalizeRequest({
      model: "public-alias",
      messages: [{ role: "user", content: "search" }],
      tools: [{ type: "function", function: { name: "WebSearch", parameters: { type: "object" } } }],
      tool_choice: { type: "function", function: { name: "WebSearch" } },
      client_metadata: { "x-codex-window-id": "private" },
    }, {
      ...options,
      publicModel: "public-alias",
      upstreamModel: "gpt-upstream",
      selectedModel: null,
      fixedReasoningEffort: null,
      injectNativeWebSearch: false,
      genericResponses: true,
    });
    expect(result.upstream.model).toBe("gpt-upstream");
    expect(result.upstream.client_metadata).toBeUndefined();
    expect(result.upstream.reasoning).toBeUndefined();
    expect(result.upstream.parallel_tool_calls).toBeUndefined();
    expect((result.upstream.tools as JsonObject[]).map((tool) => tool.name)).toEqual(["WebSearch"]);
    expect(result.upstream.tool_choice).toEqual({ type: "function", name: "WebSearch" });
    expect(result.suppressedClientWebSearchTools).toBe(0);
  });

  test("generic Responses preserves standard output controls for direct and Chat-shaped input", () => {
    const genericOptions = {
      ...options,
      publicModel: "public-alias",
      upstreamModel: "provider-model",
      selectedModel: null,
      fixedReasoningEffort: null,
      injectNativeWebSearch: false,
      genericResponses: true,
    };
    const controls = {
      max_output_tokens: 1234,
      max_tool_calls: 7,
      metadata: { purpose: "test" },
      safety_identifier: "safe-user",
      temperature: 0.4,
      top_logprobs: 3,
      top_p: 0.8,
      truncation: "auto",
      user: "legacy-user",
    };
    const direct = normalizeRequest({ input: [{ role: "user", content: "hello" }], ...controls }, genericOptions);
    const chat = normalizeRequest({ messages: [{ role: "user", content: "hello" }], ...controls }, genericOptions);
    for (const result of [direct, chat]) {
      for (const [field, value] of Object.entries(controls)) expect(result.upstream[field]).toEqual(value);
      expect(result.upstream.store).toBe(false);
      expect(result.upstream.stream).toBe(true);
    }
  });

  test("generic Responses preserves official hosted tools and defers model-specific cache validation", () => {
    const tools = [
      { type: "file_search", vector_store_ids: ["vs_1"], max_num_results: 4 },
      { type: "code_interpreter", container: { type: "auto" } },
      { type: "image_generation", quality: "high" },
      { type: "mcp", server_label: "docs", server_url: "https://mcp.example.test" },
      { type: "web_search_preview", search_context_size: "medium" },
    ];
    const result = normalizeRequest({
      input: [{ role: "user", content: "research" }],
      tools,
      prompt_cache_options: { mode: "provider-specific", ttl: "2h" },
      prompt_cache_retention: "provider-specific",
    }, {
      ...options,
      publicModel: "public-alias",
      upstreamModel: "provider-model",
      selectedModel: null,
      fixedReasoningEffort: null,
      injectNativeWebSearch: false,
      genericResponses: true,
    });
    expect(result.upstream.tools).toEqual(tools);
    expect(result.upstream.prompt_cache_options).toEqual({ mode: "provider-specific", ttl: "2h" });
    expect(result.upstream.prompt_cache_retention).toBe("provider-specific");
  });

  test("defaults outward Chat responses to non-streaming while always streaming Codex upstream", () => {
    const omitted = normalizeRequest({ messages: [{ role: "user", content: "hello" }] }, options);
    expect(omitted.wantsStream).toBeFalse();
    expect(omitted.upstream.stream).toBeTrue();

    const explicit = normalizeRequest({ messages: [{ role: "user", content: "hello" }], stream: true }, options);
    expect(explicit.wantsStream).toBeTrue();
    expect(explicit.upstream.stream).toBeTrue();
  });

  test("keeps Responses input direct while lifting instructions", () => {
    const result = normalizeRequest({
      model: "ccl-gpt-5.5-extra",
      input: [
        { type: "message", role: "system", content: [{ type: "input_text", text: "System" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] },
      ],
      stream: true,
      user: "conversation-1",
      prompt_cache_retention: "24h",
    }, options);
    expect(result.upstream.model).toBe("gpt-5.5");
    expect(result.upstream.instructions).toBe("System");
    expect(result.upstream.input).toHaveLength(1);
    expect(result.upstream.store).toBe(false);
    expect(result.upstream.service_tier).toBe("priority");
    expect(result.upstream.prompt_cache_key).toBe("conversation-1");
    expect(result.upstream.prompt_cache_retention).toBe("24h");
    expect(result.upstream.include).toContain("reasoning.encrypted_content");
  });

  test("lifts developer instructions and strips unsupported request fields", () => {
    const direct = normalizeRequest({
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "Developer direct" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] },
      ],
      context_management: { type: "compaction" },
      unknown_field: true,
    }, options);
    expect(direct.upstream.instructions).toBe("Developer direct");
    expect(direct.upstream.context_management).toBeUndefined();
    expect(direct.upstream.unknown_field).toBeUndefined();

    const chat = normalizeRequest({
      messages: [
        { role: "developer", content: "Developer chat" },
        { role: "user", content: "Hello" },
      ],
    }, options);
    expect(chat.upstream.instructions).toBe("Developer chat");
  });

  test("omits empty instructions and an unrequested service tier", () => {
    const result = normalizeRequest({
      input: [{ role: "user", content: "hello" }],
    }, options);
    expect(result.upstream.instructions).toBeUndefined();
    expect(result.upstream.service_tier).toBeUndefined();
  });

  test("flattens tools and preserves custom grammar tools", () => {
    const result = normalizeRequest({
      input: [{ role: "user", content: "edit" }],
      tools: [
        { type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object" }, strict: true } },
        { type: "custom", name: "ApplyPatch", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } },
      ],
    }, options);
    expect(result.upstream.tools).toEqual([
      { type: "function", name: "read_file", description: "Read", parameters: { type: "object" }, strict: true },
      { type: "custom", name: "ApplyPatch", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } },
    ]);
    expect(result.upstream.parallel_tool_calls).toBe(true);
  });

  test("keeps colliding normalized tool names distinct and reversible", () => {
    const collision = normalizeToolName("a.b");
    const result = normalizeRequest({
      input: [{ role: "user", content: "run" }],
      tools: [
        { type: "function", name: "a.b", parameters: { type: "object" } },
        { type: "function", name: collision, parameters: { type: "object" } },
      ],
    }, options);
    const names = (result.upstream.tools as any[]).map((tool) => tool.name as string);
    expect(new Set(names).size).toBe(2);
    expect(result.reverseToolNames.get(names[0]!)).toBe("a.b");
    expect(result.reverseToolNames.get(names[1]!)).toBe(collision);
  });

  test("converts and pairs Chat tool history while dropping orphans", () => {
    const result = normalizeRequest({
      model: "ccl-gpt-5.5",
      messages: [
        { role: "system", content: "Be concise" },
        { role: "user", content: "read" },
        { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "contents" },
        { role: "tool", tool_call_id: "orphan", content: "drop" },
        { role: "user", content: "continue" },
      ],
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
    }, options);
    expect(result.upstream.instructions).toBe("Be concise");
    expect(result.upstream.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "read" }] },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a\"}" },
      { type: "function_call_output", call_id: "call_1", output: "contents" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ]);
  });

  test("shortens paired call ids consistently", () => {
    const id = "call_" + "x".repeat(100);
    const result = normalizeRequest({
      input: [
        { type: "function_call", call_id: id, name: "tool", arguments: "{}" },
        { type: "function_call_output", call_id: id, output: "ok" },
      ],
      tools: [{ type: "function", name: "tool", parameters: { type: "object" } }],
    }, options);
    const input = result.upstream.input as Record<string, unknown>[];
    expect(input[0]?.call_id).toBe(input[1]?.call_id);
    expect(String(input[0]?.call_id)).toHaveLength(64);
  });

  test("deduplicates calls and repairs output family", () => {
    const result = normalizeRequest({
      input: [
        { type: "custom_tool_call", id: "call_1", name: "ApplyPatch", input: "patch" },
        { type: "custom_tool_call", call_id: "call_1", name: "ApplyPatch", input: "duplicate" },
        { type: "function_call_output", call_id: "call_1", output: "done" },
        { type: "custom_tool_call_output", call_id: "call_1", output: "duplicate output" },
      ],
      tools: [{ type: "custom", name: "ApplyPatch", format: { type: "text" } }],
    }, options);
    expect(result.upstream.input).toEqual([
      { type: "custom_tool_call", id: "call_1", call_id: "call_1", name: "ApplyPatch", input: "patch" },
      { type: "custom_tool_call_output", call_id: "call_1", output: "done" },
    ]);
  });

  test("uses and validates selected-model reasoning metadata", () => {
    const result = normalizeRequest({
      model: "ccl-gpt-current",
      input: [{ role: "user", content: "hello" }],
    }, { ...options, defaultReasoningEffort: null, models });
    expect(result.upstream.reasoning).toEqual({ effort: "low", summary: "concise", context: "all_turns" });
    expect(result.useResponsesLite).toBeTrue();
    expect(result.sendResponsesLiteHeader).toBeTrue();
    expect(result.upstream.instructions).toBeUndefined();
    expect(result.upstream.tools).toBeUndefined();
    expect(result.upstream.parallel_tool_calls).toBe(false);
    expect(result.upstream.text).toEqual({ verbosity: "low" });
    expect((result.upstream.input as any[])[0]).toEqual({ type: "additional_tools", role: "developer", tools: [] });
    expect(() => normalizeRequest({
      model: "ccl-gpt-current",
      input: [{ role: "user", content: "hello" }],
      reasoning: { effort: "high" },
    }, { ...options, defaultReasoningEffort: null, models })).toThrow("not supported");
    expect(() => normalizeRequest({
      model: "ccl-gpt-current-extra",
      input: [{ role: "user", content: "hello" }],
    }, { ...options, defaultReasoningEffort: null, models })).toThrow("priority service tier is not supported");
    expect(() => normalizeRequest({
      model: "ccl-gpt-current",
      input: [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] }],
    }, { ...options, defaultReasoningEffort: null, models })).toThrow("image input is not supported");
  });

  test("forces the effort encoded by a Cursor model alias", () => {
    const result = normalizeRequest({
      model: "ccl-gpt-current-max",
      input: [{ role: "user", content: "hello" }],
    }, { ...options, models });
    expect(result.publicModel).toBe("ccl-gpt-current-max");
    expect(result.upstream.model).toBe("gpt-current");
    expect(result.upstream.reasoning).toEqual({ effort: "max", summary: "concise", context: "all_turns" });

    const conflicting = normalizeRequest({
      model: "ccl-gpt-current-max",
      input: [{ role: "user", content: "hello" }],
      reasoning_effort: "low",
    }, { ...options, models });
    expect((conflicting.upstream.reasoning as any).effort).toBe("max");
  });

  test("preserves official built-in and namespace tools and rejects unknown types", () => {
    const result = normalizeRequest({
      input: [{ role: "user", content: "search" }],
      tools: [
        { type: "web_search", search_context_size: "high" },
        { type: "tool_search", execution: "client", description: "Find tools", parameters: { type: "object" } },
        { type: "namespace", name: "mcp__demo", tools: [
          { type: "function", name: "lookup", parameters: { type: "object" } },
        ] },
      ],
    }, options);
    expect((result.upstream.tools as any[]).map((tool) => tool.type)).toEqual(["web_search", "tool_search", "namespace"]);
    expect((result.upstream.tools as any[])[2].tools[0].name).toBe("lookup");
    expect(() => normalizeRequest({
      input: [{ role: "user", content: "search" }],
      tools: [{ type: "tool_search", execution: "sync", description: "Find tools", parameters: { type: "object" } }],
    }, options)).toThrow("execution must be client or server");
    expect(() => normalizeRequest({
      input: [{ role: "user", content: "search" }],
      tools: [{ type: "computer", display_width: 1024 }],
    }, options)).toThrow("unsupported tool type: computer");
  });

  test("tells Codex how to use Cursor terminal notifications without weakening the schema", () => {
    const parameters = {
      type: "object",
      properties: {
        command: { type: "string" },
        notify_on_output: {
          type: "object",
          properties: { pattern: { type: "string" } },
          required: ["pattern"],
        },
      },
      required: ["command"],
    };
    const result = normalizeRequest({
      input: [{ role: "user", content: "check" }],
      tools: [{
        type: "function",
        function: {
          name: "run_terminal_command_v2",
          description: "Run a command.",
          parameters,
        },
      }],
    }, options);
    const tool = (result.upstream.tools as any[])[0];
    expect(tool.parameters).toEqual(parameters);
    expect(tool.description).toContain("omit it unless needed");
    expect(tool.description).toContain("RE2-compatible");
  });

  test("injects native web search once for supporting models and respects tool_choice none", () => {
    const searchModel: PublishedModel = {
      ...models[0]!,
      slug: "gpt-search",
      publicId: "ccl-gpt-search",
      supportsWebSearch: true,
    };
    const injected = normalizeRequest({
      model: searchModel.publicId,
      input: [{ role: "user", content: "search" }],
    }, { ...options, defaultReasoningEffort: null, models: [searchModel] });
    expect(injected.upstream.tools).toEqual([{ type: "web_search", external_web_access: true }]);
    expect(((injected.upstream.input as any[])[0].tools as any[])).toEqual([]);
    expect(injected.upstream.tool_choice).toBe("auto");
    expect(injected.useResponsesLite).toBeTrue();
    expect(injected.sendResponsesLiteHeader).toBeFalse();

    const cursorSearchRemoved = normalizeRequest({
      model: searchModel.publicId,
      input: [{ role: "user", content: "search" }],
      tools: [
        { type: "function", name: "WebSearch", parameters: { type: "object" } },
        { type: "function", name: "read_file", parameters: { type: "object" } },
      ],
      tool_choice: { type: "function", name: "WebSearch" },
    }, { ...options, defaultReasoningEffort: null, models: [searchModel] });
    expect(cursorSearchRemoved.upstream.tools).toEqual([{ type: "web_search", external_web_access: true }]);
    expect((cursorSearchRemoved.upstream.input as any[])[0].tools).toEqual([
      { type: "function", name: "read_file", parameters: { type: "object" } },
    ]);
    expect(cursorSearchRemoved.upstream.tool_choice).toBe("auto");
    expect(cursorSearchRemoved.suppressedClientWebSearchTools).toBe(1);

    const disabled = normalizeRequest({
      model: searchModel.publicId,
      input: [{ role: "user", content: "do not search" }],
      tool_choice: "none",
    }, { ...options, defaultReasoningEffort: null, models: [searchModel] });
    expect(disabled.upstream.tools).toBeUndefined();
    expect(disabled.upstream.tool_choice).toBe("none");
    expect(disabled.injectedWebSearch).toBeFalse();
    expect(disabled.sendResponsesLiteHeader).toBeTrue();

    const explicitlyEmpty = normalizeRequest({
      model: searchModel.publicId,
      input: [{ role: "user", content: "no tools" }],
      tools: [],
    }, { ...options, defaultReasoningEffort: null, models: [searchModel] });
    expect(explicitlyEmpty.upstream.tools).toBeUndefined();
    expect(explicitlyEmpty.upstream.tool_choice).toBe("auto");
    expect(explicitlyEmpty.injectedWebSearch).toBeFalse();
    expect(explicitlyEmpty.sendResponsesLiteHeader).toBeTrue();

    const declared = normalizeRequest({
      model: searchModel.publicId,
      input: [{ role: "user", content: "search deeply" }],
      tools: [{ type: "web_search", search_context_size: "high" }],
    }, { ...options, defaultReasoningEffort: null, models: [searchModel] });
    expect(declared.upstream.tools).toEqual([
      { type: "web_search", search_context_size: "high" },
    ]);
    expect(((declared.upstream.input as any[])[0].tools as any[])).toEqual([]);

    const killed = normalizeRequest({
      model: searchModel.publicId,
      input: [{ role: "user", content: "search" }],
    }, {
      ...options,
      defaultReasoningEffort: null,
      models: [searchModel],
      injectNativeWebSearch: false,
    });
    expect(killed.injectedWebSearch).toBeFalse();
    expect(killed.upstream.tools).toBeUndefined();
    expect(killed.sendResponsesLiteHeader).toBeTrue();

    const declaredWhileKilled = normalizeRequest({
      model: searchModel.publicId,
      input: [{ role: "user", content: "search" }],
      tools: [{ type: "web_search", search_context_size: "low" }],
    }, {
      ...options,
      defaultReasoningEffort: null,
      models: [searchModel],
      injectNativeWebSearch: false,
    });
    expect(declaredWhileKilled.injectedWebSearch).toBeFalse();
    expect(declaredWhileKilled.upstream.tools).toEqual([{ type: "web_search", search_context_size: "low" }]);
    expect(declaredWhileKilled.sendResponsesLiteHeader).toBeFalse();
  });

  test("forwards supported stream and prompt-cache controls without Chat-only usage", () => {
    const result = normalizeRequest({
      model: "ccl-gpt-5.6-sol",
      input: [{ role: "user", content: "hello" }],
      stream_options: { include_usage: true, reasoning_summary_delivery: "sequential_cutoff" },
      prompt_cache_options: { mode: "implicit", ttl: "30m" },
    }, { ...options, upstreamModel: "gpt-5.6-sol" });
    expect(result.wantsUsage).toBe(true);
    expect(result.upstream.stream_options).toEqual({ reasoning_summary_delivery: "sequential_cutoff" });
    expect(result.upstream.prompt_cache_options).toEqual({ mode: "implicit", ttl: "30m" });
    expect(() => normalizeRequest({
      input: [{ role: "user", content: "hello" }],
      client_metadata: { oversized: "x".repeat(33 * 1024) },
    }, options)).toThrow("client_metadata is too large");
  });

  test("coerces bounded scalar client metadata and rejects complex values", () => {
    const result = normalizeRequest({
      input: [{ role: "user", content: "hello" }],
      client_metadata: { label: "stable", attempt: 2, enabled: false },
    }, options);
    expect(result.upstream.client_metadata).toEqual({ label: "stable", attempt: "2", enabled: "false" });
    for (const value of [null, { nested: true }, ["value"], Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => normalizeRequest({
        input: [{ role: "user", content: "hello" }],
        client_metadata: { invalid: value },
      }, options)).toThrow("must be a string, boolean, or finite number");
    }
  });

  test("preserves legacy retention and explicit cache breakpoints on supported models", () => {
    const legacy = normalizeRequest({
      model: "ccl-gpt-5.5",
      input: [{ role: "user", content: "hello" }],
      prompt_cache_retention: "24h",
    }, options);
    expect(legacy.upstream.prompt_cache_retention).toBe("24h");
    const modern = normalizeRequest({
      model: "ccl-gpt-5.6-sol",
      messages: [{
        role: "user",
        content: [{ type: "text", text: "stable", prompt_cache_breakpoint: { mode: "explicit" } }],
      }],
      prompt_cache_options: { mode: "explicit" },
    }, { ...options, upstreamModel: "gpt-5.6-sol" });
    expect((((modern.upstream.input as any[])[0].content as any[])[0]).prompt_cache_breakpoint).toEqual({ mode: "explicit" });
  });

  test("drops unsupported implicit cache options but rejects explicit controls", () => {
    const legacy = normalizeRequest({
      model: "ccl-gpt-5.5",
      prompt_cache_key: "legacy-conversation",
      prompt_cache_options: { mode: "implicit", ttl: "30m" },
      input: [{ role: "user", content: "hello" }],
    }, options);
    expect(legacy.upstream.prompt_cache_options).toBeUndefined();
    expect(legacy.upstream.prompt_cache_key).toBe("legacy-conversation");
    expect(() => normalizeRequest({
      model: "ccl-gpt-5.5",
      prompt_cache_options: { mode: "explicit" },
      input: [{ role: "user", content: "hello" }],
    }, options)).toThrow("prompt_cache_options is not supported by gpt-5.5");
    expect(() => normalizeRequest({
      model: "ccl-gpt-5.5",
      prompt_cache_options: { mode: "implicit" },
      input: [{
        role: "user",
        content: [{ type: "input_text", text: "hello", prompt_cache_breakpoint: { mode: "explicit" } }],
      }],
    }, options)).toThrow("prompt_cache_breakpoint is not supported by gpt-5.5");
  });

  test("places synthesized reasoning before assistant output", () => {
    const result = normalizeRequest({
      messages: [
        { role: "user", content: "question" },
        { role: "assistant", reasoning_content: "thinking", content: "answer" },
        { role: "user", content: "continue" },
      ],
    }, options);
    expect((result.upstream.input as any[]).map((item) => `${item.type}:${item.role ?? "-"}`)).toEqual([
      "message:user",
      "reasoning:-",
      "message:assistant",
      "message:user",
    ]);
  });

  test("round-trips typed response items from Chat history", () => {
    const encrypted = reasoningSignature();
    const result = normalizeRequest({
      messages: [
        { role: "user", content: "read" },
        {
          role: "assistant",
          content: null,
          response_items: [
            { type: "reasoning", encrypted_content: encrypted, summary: [] },
            { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "ok" },
      ],
      tools: [{ type: "function", name: "read_file", parameters: { type: "object" } }],
    }, options);
    expect(result.upstream.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "read" }] },
      { type: "reasoning", encrypted_content: encrypted, summary: [] },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ]);
  });

  test("does not renormalize upstream tool names in typed response items", () => {
    const originalName = "a.b";
    const wireName = normalizeToolName(originalName);
    const result = normalizeRequest({
      messages: [
        { role: "user", content: "run" },
        {
          role: "assistant",
          content: null,
          response_items: [{ type: "function_call", call_id: "call_1", name: wireName, arguments: "{}" }],
        },
        { role: "tool", tool_call_id: "call_1", content: "ok" },
      ],
      tools: [{ type: "function", name: originalName, parameters: { type: "object" } }],
    }, options);
    expect((result.upstream.tools as any[])[0].name).toBe(wireName);
    expect((result.upstream.input as any[]).find((item) => item.type === "function_call")?.name).toBe(wireName);
  });

  test("merges partial response items with ordinary Chat content and tool calls", () => {
    const encrypted = reasoningSignature();
    const result = normalizeRequest({
      messages: [
        { role: "user", content: "read" },
        {
          role: "assistant",
          content: "working",
          response_items: [{ type: "reasoning", encrypted_content: encrypted, summary: [] }],
          tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "ok" },
      ],
      tools: [{ type: "function", name: "read_file", parameters: { type: "object" } }],
    }, options);
    expect((result.upstream.input as any[]).map((item) => item.type)).toEqual([
      "message", "reasoning", "message", "function_call", "function_call_output",
    ]);
  });

  test("round-trips client tool-search calls and structured results", () => {
    const result = normalizeRequest({
      messages: [
        { role: "user", content: "find calendar" },
        {
          role: "assistant",
          content: null,
          response_items: [{ type: "tool_search_call", call_id: "search_1", execution: "client", arguments: { query: "calendar" } }],
          tool_calls: [{ id: "search_1", type: "function", function: { name: "tool_search", arguments: '{"query":"calendar"}' } }],
        },
        { role: "tool", tool_call_id: "search_1", content: '{"tools":[{"type":"function","name":"calendar_create"}]}' },
      ],
      tools: [{ type: "tool_search", execution: "client", description: "Find tools", parameters: { type: "object" } }],
    }, options);
    expect(result.upstream.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "find calendar" }] },
      { type: "tool_search_call", call_id: "search_1", execution: "client", arguments: { query: "calendar" } },
      {
        type: "tool_search_output",
        call_id: "search_1",
        status: "completed",
        execution: "client",
        tools: [{ type: "function", name: "calendar_create" }],
      },
    ]);
  });

  test("round-trips native web-search calls and cited response items", () => {
    const result = normalizeRequest({
      messages: [
        { role: "user", content: "search OpenAI" },
        {
          role: "assistant",
          content: "OpenAI",
          response_items: [
            {
              type: "web_search_call",
              id: "ws_1234567890123456",
              status: "completed",
              action: { type: "search", query: "OpenAI", sources: [{ type: "url", url: "https://openai.com" }] },
            },
            {
              type: "message",
              id: "msg_1234567890123456",
              role: "assistant",
              content: [{
                type: "output_text",
                text: "OpenAI",
                annotations: [{ type: "url_citation", url: "https://openai.com", title: "OpenAI", start_index: 0, end_index: 6 }],
              }],
            },
          ],
        },
        { role: "user", content: "continue" },
      ],
    }, options);
    const input = result.upstream.input as any[];
    expect(input.map((item) => item.type ?? `message:${item.role}`)).toEqual([
      "message", "web_search_call", "message", "message",
    ]);
    expect(input[1].action.sources[0].url).toBe("https://openai.com");
    expect(input[2].content[0].annotations[0].type).toBe("url_citation");

    const chatOnly = normalizeRequest({
      messages: [
        { role: "user", content: "search OpenAI" },
        {
          role: "assistant",
          content: "OpenAI",
          annotations: [{
            type: "url_citation",
            url_citation: { url: "https://openai.com", title: "OpenAI", start_index: 0, end_index: 6 },
          }],
        },
        { role: "user", content: "continue" },
      ],
    }, options);
    expect(((chatOnly.upstream.input as any[])[1].content[0].annotations[0])).toEqual({
      type: "url_citation",
      url: "https://openai.com",
      title: "OpenAI",
      start_index: 0,
      end_index: 6,
    });
  });

  test("derives a stable conversation-specific cache key when Cursor omits one", () => {
    const first = normalizeRequest({
      instructions: "initial context",
      input: [{ role: "user", content: "one" }],
      tools: [{ type: "function", name: "first", parameters: { type: "object" } }],
    }, options);
    const same = normalizeRequest({
      instructions: "updated context",
      input: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }],
      tools: [{ type: "function", name: "second", parameters: { type: "object" } }],
    }, options);
    const other = normalizeRequest({ input: [{ role: "user", content: "different" }] }, options);
    expect(first.promptCacheKey).toBe(same.promptCacheKey);
    expect(first.promptCacheKey).not.toBe(other.promptCacheKey);
    expect(first.promptCacheKey).toHaveLength(64);
  });

  test("prioritizes explicit transport and thread identity over a shared user", () => {
    const header = normalizeRequest({
      user: "shared-user",
      client_metadata: { thread_id: "metadata-thread" },
      input: [{ role: "user", content: "hello" }],
    }, { ...options, conversationIdentity: "header-thread" });
    expect(header.promptCacheKey).toBe("header-thread");

    const metadata = normalizeRequest({
      user: "shared-user",
      client_metadata: { thread_id: "metadata-thread", session_id: "session" },
      input: [{ role: "user", content: "hello" }],
    }, options);
    expect(metadata.promptCacheKey).toBe("metadata-thread");
  });

  test("rejects a dangling forced tool choice on Responses Lite", () => {
    expect(() => normalizeRequest({
      model: "ccl-gpt-current",
      input: [{ role: "user", content: "hello" }],
      tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      tool_choice: { type: "function", name: "lookup" },
    }, { ...options, defaultReasoningEffort: null, models })).toThrow("does not support object-form tool_choice");
  });

  test("preserves supported Chat image detail", () => {
    const result = normalizeRequest({
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==", detail: "original" } }] }],
    }, options);
    expect(result.upstream.input).toEqual([{
      type: "message",
      role: "user",
      content: [{ type: "input_image", image_url: "data:image/png;base64,AA==", detail: "original" }],
    }]);
  });

  test("preserves Responses and standard Chat file parts instead of silently dropping them", () => {
    const result = normalizeRequest({
      messages: [{ role: "user", content: [
        { type: "text", text: "read this" },
        { type: "input_file", file_data: "data:application/pdf;base64,AA==", filename: "a.pdf" },
        { type: "file", file: { file_id: "file-1", filename: "b.pdf" } },
      ] }],
    }, options);
    expect(result.upstream.input).toEqual([{
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "read this" },
        { type: "input_file", file_data: "data:application/pdf;base64,AA==", filename: "a.pdf" },
        { type: "input_file", file_id: "file-1", filename: "b.pdf" },
      ],
    }]);
  });

  test("normalizes model-specific image detail and multimodal tool outputs", () => {
    const imageModel: PublishedModel = {
      ...models[0]!,
      slug: "gpt-image",
      publicId: "ccl-gpt-image",
      useResponsesLite: false,
      inputModalities: ["text", "image", "audio"],
      supportsImageDetailOriginal: false,
    };
    const result = normalizeRequest({
      model: imageModel.publicId,
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==", detail: "original" } }] },
        { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "inspect", arguments: "{}" } }] },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [
            { type: "text", text: "caption" },
            { type: "text", text: "opaque", _meta: { "codex/encryptedContent": true } },
            { type: "image", data: "AA==", mimeType: "image/png", _meta: { "codex/imageDetail": "original" } },
            { type: "audio", data: "AA==", mimeType: "audio/wav" },
          ],
        },
      ],
      tools: [{ type: "function", name: "inspect", parameters: { type: "object" } }],
    }, { ...options, defaultReasoningEffort: null, models: [imageModel] });
    const input = result.upstream.input as any[];
    expect(input[0].content[0].detail).toBeUndefined();
    expect(input[2].output).toEqual([
      { type: "input_text", text: "caption" },
      { type: "encrypted_content", encrypted_content: "opaque" },
      { type: "input_image", image_url: "data:image/png;base64,AA==", detail: "high" },
      { type: "input_audio", audio_url: "data:audio/wav;base64,AA==" },
    ]);
  });

  test("strips image detail from every Responses Lite input location", () => {
    const liteImageModel: PublishedModel = {
      ...models[0]!,
      slug: "gpt-lite-image",
      publicId: "ccl-gpt-lite-image",
      inputModalities: ["text", "image"],
      supportsImageDetailOriginal: true,
    };
    const result = normalizeRequest({
      model: liteImageModel.publicId,
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==", detail: "original" } }] },
        { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "inspect", arguments: "{}" } }] },
        {
          role: "tool",
          tool_call_id: "call_1",
          content: [{ type: "image", data: "AA==", mimeType: "image/png", _meta: { "codex/imageDetail": "original" } }],
        },
      ],
      tools: [{ type: "function", name: "inspect", parameters: { type: "object" } }],
    }, { ...options, defaultReasoningEffort: null, models: [liteImageModel] });
    const images = (result.upstream.input as any[]).flatMap((item) => [
      ...(Array.isArray(item.content) ? item.content : []),
      ...(Array.isArray(item.output) ? item.output : []),
    ]).filter((part) => part.type === "input_image");
    expect(images).toHaveLength(2);
    expect(images.every((part) => part.detail === undefined)).toBeTrue();
  });

  test("omits unsupported or disabled reasoning summaries", () => {
    const noSummary: PublishedModel = { ...models[0]!, supportsReasoningSummary: false };
    const unsupported = normalizeRequest({
      model: noSummary.publicId,
      input: [{ role: "user", content: "hello" }],
      stream_options: { reasoning_summary_delivery: "sequential_cutoff" },
    }, { ...options, defaultReasoningEffort: null, models: [noSummary] });
    expect(unsupported.upstream.reasoning).toEqual({ effort: "low", context: "all_turns" });
    expect(unsupported.upstream.stream_options).toBeUndefined();
    const disabled = normalizeRequest({
      input: [{ role: "user", content: "hello" }],
      reasoning: { summary: "none" },
    }, options);
    expect(disabled.upstream.reasoning).toEqual({ effort: "high" });
  });
});

function reasoningSignature(): string {
  const bytes = Buffer.alloc(73);
  bytes[0] = 0x80;
  return bytes.toString("base64url");
}
