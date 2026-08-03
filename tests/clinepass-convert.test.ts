import { describe, expect, test } from "bun:test";
import { ChatChunkMapper, mapChatCompletionResponse, toChatCompletionsRequest } from "../src/clinepass-convert.ts";
import type { JsonObject } from "../src/types.ts";

const MAPPER_OPTIONS = {
  publicModel: "ccl-kimi-k3",
  reverseToolNames: new Map<string, string>(),
  customToolNames: new Set<string>(),
};

function responsesRequest(): JsonObject {
  return {
    model: "ccl-kimi-k3",
    instructions: "Be helpful.",
    input: [
      { type: "message", role: "system", content: [{ type: "input_text", text: "System rule." }] },
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "hi" },
          { type: "input_image", image_url: "data:image/png;base64,AA", detail: "high" },
        ],
      },
      { type: "reasoning", summary: [{ type: "summary_text", text: "thinking..." }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{\"path\":\"a\"}" },
      {
        type: "function_call_output",
        call_id: "c1",
        output: [
          { type: "input_text", text: "file contents" },
          { type: "input_image", image_url: "data:image/png;base64,BB" },
        ],
      },
      { type: "custom_tool_call", call_id: "c2", name: "ApplyPatch", input: "*** Begin Patch" },
      { type: "custom_tool_call_output", call_id: "c2", output: "ok" },
      { type: "web_search_call", id: "ws1", status: "completed" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    ],
    tools: [
      { type: "function", name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } },
      { type: "custom", name: "ApplyPatch", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } },
      { type: "namespace", name: "mcp", tools: [{ type: "function", name: "search", parameters: { type: "object" } }] },
      { type: "tool_search", execution: "client", description: "find tools", parameters: { type: "object", properties: { query: { type: "string" } } } },
      { type: "tool_search", execution: "server" },
      { type: "web_search", external_web_access: true },
      { type: "function", name: "WebSearch", description: "cursor search", parameters: { type: "object" } },
    ],
    tool_choice: "auto",
    reasoning: { effort: "medium", summary: "auto", context: "all_turns" },
    store: true,
    prompt_cache_key: "key",
    prompt_cache_options: { mode: "implicit", ttl: "30m" },
    stream: true,
    stream_options: { include_usage: true, reasoning_summary_delivery: "sequential_cutoff" },
    client_metadata: { session_id: "s" },
    text: { verbosity: "low" },
  };
}

describe("toChatCompletionsRequest", () => {
  test("standard Chat profile omits Kimi effort mapping and reasoning placeholders", () => {
    const conversion = toChatCompletionsRequest({
      reasoning: { effort: "max" },
      messages: [{ role: "assistant", content: null, tool_calls: [{
        id: "call_1", type: "function", function: { name: "tool", arguments: "{}" },
      }] }],
    }, "standard");
    expect(conversion.body.reasoning_effort).toBeUndefined();
    expect((conversion.body.messages as JsonObject[])[0]!.reasoning_content).toBeUndefined();
  });

  test("down-converts Responses-shaped bodies to a strict Chat body", () => {
    const { body } = toChatCompletionsRequest(responsesRequest());
    expect(body.store).toBeUndefined();
    expect(body.prompt_cache_key).toBeUndefined();
    expect(body.prompt_cache_options).toBeUndefined();
    expect(body.client_metadata).toBeUndefined();
    expect(body.text).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
    expect(body.input).toBeUndefined();
    expect(body.instructions).toBeUndefined();
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.reasoning_effort).toBe("high");
    expect(body.tool_choice).toBe("auto");

    const messages = body.messages as JsonObject[];
    expect(messages[0]).toEqual({ role: "system", content: "Be helpful.\n\nSystem rule." });
    expect(messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "hi" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
      ],
    });
    expect(messages[2]).toEqual({
      role: "assistant",
      content: "answer",
      reasoning_content: "thinking...",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }],
    });
    expect(messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "file contents" });
    expect(messages[4]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Image content from the previous tool result:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,BB" } },
      ],
    });
    expect(messages[5]).toEqual({
      role: "assistant",
      content: null,
      reasoning_content: "tool call",
      tool_calls: [{
        id: "c2",
        type: "function",
        function: { name: "ApplyPatch", arguments: JSON.stringify({ input: "*** Begin Patch" }) },
      }],
    });
    expect(messages[6]).toEqual({ role: "tool", tool_call_id: "c2", content: "ok" });
    expect(messages[7]).toEqual({ role: "user", content: "next" });
    expect(messages.some((message) => JSON.stringify(message).includes("web_search"))).toBe(false);
  });

  test("maps Codex-only tool declarations and keeps client tools", () => {
    const { body, customToolNames, reverseToolNames } = toChatCompletionsRequest(responsesRequest());
    const tools = body.tools as JsonObject[];
    const byName = new Map(tools.map((tool) => [(tool.function as JsonObject).name as string, tool.function as JsonObject]));
    expect([...byName.keys()].sort()).toEqual(["ApplyPatch", "WebSearch", "mcp__search", "read_file", "tool_search"]);
    expect(customToolNames.has("ApplyPatch")).toBe(true);
    const applyPatch = byName.get("ApplyPatch")!;
    expect((applyPatch.parameters as JsonObject).required).toEqual(["input"]);
    expect(applyPatch.description).toContain("Original tool definition:");
    expect(applyPatch.description).toContain("lark");
    expect((byName.get("tool_search")!.parameters as JsonObject).properties).toEqual({ query: { type: "string" } });
    expect(reverseToolNames.get("mcp__search")).toBe("mcp__search");
    expect(byName.has("web_search")).toBe(false);
  });

  test("appends the terminal notification guidance to the Cursor terminal tool", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "run_terminal_command_v2", description: "Run.", parameters: { type: "object" } } }],
    });
    const fn = (body.tools as JsonObject[])[0]!.function as JsonObject;
    expect(fn.description).toContain("RE2-compatible");
  });

  test("maps reasoning efforts to Kimi values and omits unknown ones", () => {
    const effort = (value: unknown) => toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [{ role: "user", content: "hi" }],
      reasoning: { effort: value },
    }).body.reasoning_effort;
    expect(effort("low")).toBe("low");
    expect(effort("medium")).toBe("high");
    expect(effort("high")).toBe("high");
    expect(effort("xhigh")).toBe("max");
    expect(effort("max")).toBe("max");
    expect(effort("minimal")).toBeUndefined();
  });

  test("keeps chat-shaped history with reasoning, scalar fields, and hoisted tool images", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [
        { role: "system", content: "rules" },
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "answer",
          reasoning_content: "chain",
          tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }],
          annotations: [{ type: "url_citation", url: "https://example.com" }],
        },
        {
          role: "tool",
          tool_call_id: "c1",
          content: [
            { type: "text", text: "contents" },
            { type: "image_url", image_url: { url: "data:image/png;base64,CC" } },
          ],
        },
      ],
      temperature: 0.4,
      max_tokens: 4096,
      reasoning_effort: "max",
    });
    expect(body.temperature).toBe(0.4);
    expect(body.max_tokens).toBe(4096);
    expect(body.reasoning_effort).toBe("max");
    const messages = body.messages as JsonObject[];
    expect(messages[0]).toEqual({ role: "system", content: "rules" });
    expect(messages[2]).toEqual({
      role: "assistant",
      content: "answer",
      reasoning_content: "chain",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }],
    });
    expect((messages[2] as JsonObject).annotations).toBeUndefined();
    expect(messages[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "contents" });
    expect(messages[4]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Image content from the previous tool result:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,CC" } },
      ],
    });
  });

  test("hoists parallel tool-result images only after every tool result", () => {
    const requests: JsonObject[] = [{
      messages: [
        { role: "user", content: "inspect" },
        {
          role: "assistant",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "first", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "second", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
        { role: "tool", tool_call_id: "c2", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,BB" } }] },
      ],
    }, {
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "inspect" }] },
        { type: "function_call", call_id: "c1", name: "first", arguments: "{}" },
        { type: "function_call", call_id: "c2", name: "second", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: [{ type: "input_image", image_url: "data:image/png;base64,AA" }] },
        { type: "function_call_output", call_id: "c2", output: [{ type: "input_image", image_url: "data:image/png;base64,BB" }] },
      ],
    }];
    for (const raw of requests) {
      const messages = toChatCompletionsRequest(raw).body.messages as JsonObject[];
      expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
      expect(messages.slice(2, 4).map((message) => message.tool_call_id)).toEqual(["c1", "c2"]);
      expect(messages[4]!.content).toEqual([
        { type: "text", text: "Image content from the previous tool result:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
        { type: "image_url", image_url: { url: "data:image/png;base64,BB" } },
      ]);
    }
  });

  test("re-wraps raw custom-tool arguments from chat history", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c2", type: "function", function: { name: "ApplyPatch", arguments: "*** Begin Patch" } }],
        },
        { role: "tool", tool_call_id: "c2", content: "ok" },
      ],
      tools: [{ type: "custom", name: "ApplyPatch", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } }],
    });
    const assistant = (body.messages as JsonObject[])[1]!;
    const call = (assistant.tool_calls as JsonObject[])[0]!;
    expect((call.function as JsonObject).arguments).toBe(JSON.stringify({ input: "*** Begin Patch" }));
  });

  test("backfills reasoning placeholders on tool-call assistant messages (Moonshot requirement)", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "ok" },
        {
          role: "assistant",
          content: null,
          reasoning_content: "real thinking",
          tool_calls: [{ id: "c2", type: "function", function: { name: "read_file", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c2", content: "ok" },
      ],
    });
    const messages = body.messages as JsonObject[];
    expect(messages[1]!.reasoning_content).toBe("tool call");
    expect(messages[3]!.reasoning_content).toBe("real thinking");
  });

  test("collapses mid-history system messages to the head", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [
        { role: "system", content: "first" },
        { role: "user", content: "hi" },
        { role: "system", content: "second" },
        { role: "assistant", content: "done" },
      ],
    });
    expect(body.messages).toEqual([
      { role: "system", content: "first\n\nsecond" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "done" },
    ]);
  });

  test("attaches trailing reasoning to the previous assistant message", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "reasoning", summary: [{ type: "summary_text", text: "first thought" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "again" }] },
        { type: "reasoning", summary: [{ type: "summary_text", text: "leftover" }] },
      ],
    });
    const messages = body.messages as JsonObject[];
    expect(messages).toHaveLength(3);
    expect(messages[1]).toEqual({
      role: "assistant",
      content: "answer",
      reasoning_content: "first thought\n\nleftover",
    });
    expect(messages.some((message) => message.role === "assistant" && message.content === null)).toBe(false);
  });

  test("re-declares dynamically loaded tools from tool_search_output history", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "tool_search_call", call_id: "ts1", execution: "client", arguments: { query: "mcp" } },
        {
          type: "tool_search_output",
          call_id: "ts1",
          execution: "client",
          tools: [{ type: "function", name: "mcp__github__search", parameters: { type: "object" } }],
        },
      ],
      tools: [{ type: "tool_search", execution: "client", description: "find", parameters: { type: "object" } }],
    });
    const names = (body.tools as JsonObject[]).map((tool) => (tool.function as JsonObject).name);
    expect(names).toContain("tool_search");
    expect(names).toContain("mcp__github__search");
    const toolMessage = (body.messages as JsonObject[]).find((message) => message.role === "tool")!;
    expect(toolMessage.tool_call_id).toBe("ts1");
  });

  test("converts Responses and standard Chat file parts and passes input_audio through", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "see attachments" },
          { type: "input_file", file_data: "data:application/pdf;base64,AA", filename: "a.pdf" },
          { type: "file", file: { file_id: "file-1", filename: "b.pdf" } },
          { type: "input_audio", input_audio: { data: "AA", format: "wav" } },
        ],
      }],
    });
    const content = (body.messages as JsonObject[])[0]!.content as JsonObject[];
    expect(content[1]).toEqual({
      type: "file",
      file: { file_data: "data:application/pdf;base64,AA", filename: "a.pdf" },
    });
    expect(content[2]).toEqual({ type: "file", file: { file_id: "file-1", filename: "b.pdf" } });
    expect(content[3]).toEqual({ type: "input_audio", input_audio: { data: "AA", format: "wav" } });
  });

  test("deduplicates tool declarations and normalizes parameters", () => {
    const { body } = toChatCompletionsRequest({
      model: "ccl-kimi-k3",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { type: "function", name: "read_file", parameters: null },
        { type: "function", name: "read_file", parameters: { type: "object" } },
      ],
    });
    const tools = body.tools as JsonObject[];
    expect(tools).toHaveLength(1);
    expect((tools[0]!.function as JsonObject).parameters).toEqual({ type: "object", properties: {} });
  });
});

function chunkFrom(events: JsonObject[]): JsonObject[] {
  const mapper = new ChatChunkMapper(MAPPER_OPTIONS);
  const out: JsonObject[] = [];
  for (const event of events) out.push(...mapper.consume(event));
  out.push(...mapper.finish());
  return out;
}

describe("ChatChunkMapper", () => {
  test("normalizes reasoning deltas and synthesizes terminal response_items", () => {
    const out = chunkFrom([
      { model: "cline-pass/kimi-k3", choices: [{ index: 0, delta: { reasoning: "think " }, finish_reason: null }] },
      { model: "cline-pass/kimi-k3", choices: [{ index: 0, delta: { reasoning_content: "more" }, finish_reason: null }] },
      { model: "cline-pass/kimi-k3", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] },
      { model: "cline-pass/kimi-k3", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { model: "cline-pass/kimi-k3", choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
    ]);
    expect(out).toHaveLength(5);
    const first = out[0]!.choices as JsonObject[];
    expect((first[0]!.delta as JsonObject).reasoning_content).toBe("think ");
    expect((first[0]!.delta as JsonObject).reasoning).toBeUndefined();
    expect(out.every((chunk) => chunk.model === "ccl-kimi-k3")).toBe(true);
    const finish = out[3]!.choices as JsonObject[];
    const items = (finish[0]!.delta as JsonObject).response_items as JsonObject[];
    expect(items[0]).toEqual({ type: "reasoning", summary: [{ type: "summary_text", text: "think more" }] });
    expect(items[1]).toEqual({ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] });
    expect((out[4]!.usage as JsonObject).total_tokens).toBe(4);
  });

  test("synthesizes a terminal chunk when upstream omits finish_reason", () => {
    const out = chunkFrom([
      { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] },
    ]);
    expect(out).toHaveLength(2);
    const terminal = (out[1]!.choices as JsonObject[])[0]!;
    expect(terminal.finish_reason).toBe("stop");
    expect((terminal.delta as JsonObject).response_items).toBeDefined();
  });

  test("buffers emulated custom tools and emits raw payloads with a custom_tool_call item", () => {
    const options = {
      ...MAPPER_OPTIONS,
      customToolNames: new Set(["ApplyPatch"]),
    };
    const mapper = new ChatChunkMapper(options);
    const out: JsonObject[] = [];
    const events: JsonObject[] = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "ApplyPatch", arguments: "" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"in" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "put\":\"*** patch\"}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    for (const event of events) out.push(...mapper.consume(event));
    out.push(...mapper.finish());
    const serialized = out.map((chunk) => JSON.stringify(chunk)).join("\n");
    expect(serialized).not.toContain("\\\"in");
    const payloadChunk = out.find((chunk) => JSON.stringify(chunk).includes("*** patch"));
    expect(payloadChunk).toBeDefined();
    const finishChunk = out[out.length - 1]!;
    const items = ((finishChunk.choices as JsonObject[])[0]!.delta as JsonObject).response_items as JsonObject[];
    expect(items).toEqual([{ type: "custom_tool_call", call_id: "c1", name: "ApplyPatch", input: "*** patch" }]);
  });

  test("buffers the Cursor terminal tool and removes an invalid notify_on_output", () => {
    const mapper = new ChatChunkMapper(MAPPER_OPTIONS);
    const out: JsonObject[] = [];
    const events: JsonObject[] = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c9", type: "function", function: { name: "run_terminal_command_v2", arguments: "" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"command\":\"ls\",\"notify_on_output\":{}}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    for (const event of events) out.push(...mapper.consume(event));
    const payloadChunk = out.find((chunk) => JSON.stringify(chunk).includes("\\\"command\\\":\\\"ls\\\""))!;
    expect(payloadChunk).toBeDefined();
    const argumentsText = JSON.stringify(payloadChunk);
    expect(argumentsText).not.toContain("notify_on_output");
    const items = ((out[out.length - 1]!.choices as JsonObject[])[0]!.delta as JsonObject).response_items as JsonObject[];
    expect(items).toEqual([{
      type: "function_call",
      call_id: "c9",
      name: "run_terminal_command_v2",
      arguments: "{\"command\":\"ls\"}",
    }]);
  });

  test("streams regular tool calls live without buffering", () => {
    const mapper = new ChatChunkMapper(MAPPER_OPTIONS);
    const out: JsonObject[] = [];
    for (const event of [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: "" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"pa" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ] as JsonObject[]) out.push(...mapper.consume(event));
    expect(JSON.stringify(out[1])).toContain("\\\"pa");
    const items = ((out[2]!.choices as JsonObject[])[0]!.delta as JsonObject).response_items as JsonObject[];
    expect(items).toEqual([{ type: "function_call", call_id: "c1", name: "read_file", arguments: "{\"pa" }]);
  });
});

describe("mapChatCompletionResponse", () => {
  test("normalizes reasoning, unwraps custom tools, and attaches response_items", () => {
    const completion: JsonObject = {
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "cline-pass/kimi-k3",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: "done",
          reasoning: "chain",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "ApplyPatch", arguments: "{\"input\":\"*** patch\"}" } },
            { id: "c2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } },
          ],
        },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    };
    const mapped = mapChatCompletionResponse(completion, {
      ...MAPPER_OPTIONS,
      reverseToolNames: new Map([
        ["ApplyPatch", "mcp__patch__apply"],
        ["read_file", "mcp__files__read"],
      ]),
      customToolNames: new Set(["ApplyPatch"]),
    });
    expect(mapped.model).toBe("ccl-kimi-k3");
    const message = ((mapped.choices as JsonObject[])[0]!.message as JsonObject);
    expect(message.reasoning).toBeUndefined();
    expect(message.reasoning_content).toBe("chain");
    const calls = message.tool_calls as JsonObject[];
    expect((calls[0]!.function as JsonObject).name).toBe("mcp__patch__apply");
    expect((calls[1]!.function as JsonObject).name).toBe("mcp__files__read");
    expect((calls[0]!.function as JsonObject).arguments).toBe("*** patch");
    expect((calls[1]!.function as JsonObject).arguments).toBe("{\"path\":\"a\"}");
    expect(message.response_items).toEqual([
      { type: "reasoning", summary: [{ type: "summary_text", text: "chain" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      { type: "custom_tool_call", call_id: "c1", name: "mcp__patch__apply", input: "*** patch" },
      { type: "function_call", call_id: "c2", name: "mcp__files__read", arguments: "{\"path\":\"a\"}" },
    ]);
  });
});
