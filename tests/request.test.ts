import { describe, expect, test } from "bun:test";
import type { PublishedModel } from "../src/models.ts";
import { normalizeRequest } from "../src/protocol/request.ts";

const options = {
  installationId: "11111111-1111-4111-8111-111111111111",
  defaultModel: "ccl-gpt-5.5",
  defaultReasoningEffort: "high" as const,
};

const models: PublishedModel[] = [{
  slug: "gpt-current",
  publicId: "ccl-gpt-current",
  displayName: "GPT Current",
  defaultReasoningEffort: "low" as const,
  supportedReasoningEfforts: ["low", "medium"],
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
    expect(result.upstream.reasoning).toEqual({ effort: "low", summary: "auto", context: "all_turns" });
    expect(result.useResponsesLite).toBeTrue();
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

  test("forwards supported stream and prompt-cache controls without Chat-only usage", () => {
    const result = normalizeRequest({
      model: "ccl-gpt-5.6-sol",
      input: [{ role: "user", content: "hello" }],
      stream_options: { include_usage: true, reasoning_summary_delivery: "sequential_cutoff" },
      prompt_cache_options: { mode: "implicit", ttl: "30m" },
    }, options);
    expect(result.wantsUsage).toBe(true);
    expect(result.upstream.stream_options).toEqual({ reasoning_summary_delivery: "sequential_cutoff" });
    expect(result.upstream.prompt_cache_options).toEqual({ mode: "implicit", ttl: "30m" });
    expect(() => normalizeRequest({
      input: [{ role: "user", content: "hello" }],
      client_metadata: { oversized: "x".repeat(33 * 1024) },
    }, options)).toThrow("client_metadata is too large");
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
    }, options);
    expect((((modern.upstream.input as any[])[0].content as any[])[0]).prompt_cache_breakpoint).toEqual({ mode: "explicit" });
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
      { type: "input_image", image_url: "data:image/png;base64,AA==", detail: "high" },
      { type: "input_audio", audio_url: "data:audio/wav;base64,AA==" },
    ]);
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
