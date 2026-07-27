import { describe, expect, test } from "bun:test";
import { AppError } from "../src/errors.ts";
import { ChatAccumulator, repairCursorToolPayload } from "../src/protocol/response.ts";

function deltas(chunks: Record<string, unknown>[]): Record<string, unknown>[] {
  return chunks.flatMap((chunk) => (chunk.choices as Record<string, unknown>[]).map((choice) => choice.delta as Record<string, unknown>));
}

describe("Responses to Chat stream mapping", () => {
  test("uses done text when no delta was emitted", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({ type: "response.output_text.done", item_id: "msg_1", text: "hello" });
    expect(deltas(chunks).at(-1)).toEqual({ content: "hello" });
    mapper.consume({ type: "response.completed", response: { status: "completed" } });
    expect((mapper.toCompletion().choices as any)[0].message.content).toBe("hello");
  });

  test("recovers a custom tool call when added and deltas are missing", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({
      type: "response.output_item.done",
      output_index: 2,
      item: { type: "custom_tool_call", id: "item_1", call_id: "call_1", name: "ApplyPatch", input: "*** Begin Patch" },
    });
    expect(deltas(chunks)).toEqual([
      { role: "assistant", content: "" },
      { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ApplyPatch", arguments: "" } }] },
      { tool_calls: [{ index: 0, function: { arguments: "*** Begin Patch" } }] },
    ]);
    const terminal = mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    expect((terminal.at(-1)?.choices as any)[0].finish_reason).toBe("tool_calls");
  });

  test("buffers late-name custom input and handles interleaved calls", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    expect(mapper.consume({ type: "response.custom_tool_call_input.delta", output_index: 3, delta: "A" })).toEqual([]);
    mapper.consume({ type: "response.output_item.added", output_index: 4, item: { type: "function_call", id: "item_b", call_id: "call_b", name: "other" } });
    const first = mapper.consume({ type: "response.function_call_arguments.delta", output_index: 4, item_id: "item_b", delta: "{}" });
    expect((deltas(first)[0]?.tool_calls as any)[0].index).toBe(1);
    const late = mapper.consume({ type: "response.output_item.done", output_index: 3, item: { type: "custom_tool_call", id: "item_a", call_id: "call_a", name: "ApplyPatch", input: "A" } });
    expect((deltas(late)[0]?.tool_calls as any)[0].index).toBe(0);
  });

  test("defers announcement until a late call id arrives", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    expect(mapper.consume({
      type: "response.output_item.added",
      output_index: 1,
      item: { type: "function_call", id: "item_1", name: "read_file" },
    })).toEqual([]);
    const chunks = mapper.consume({
      type: "response.output_item.done",
      output_index: 1,
      item: { type: "function_call", id: "item_1", call_id: "late_call", name: "read_file", arguments: "{}" },
    });
    expect((deltas(chunks)[1]?.tool_calls as any)[0].id).toBe("late_call");
  });

  test("uses a full done tool payload after partial deltas and emits its missing suffix", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "item_1", call_id: "call_1", name: "read_file" },
    });
    const partial = mapper.consume({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: "item_1",
      delta: '{"path":',
    });
    expect(deltas(partial).at(-1)).toEqual({
      tool_calls: [{ index: 0, function: { arguments: '{"path":' } }],
    });
    const done = mapper.consume({
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "item_1",
      arguments: '{"path":"a"}',
    });
    expect(deltas(done).at(-1)).toEqual({
      tool_calls: [{ index: 0, function: { arguments: '"a"}' } }],
    });
    mapper.consume({
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "function_call", id: "item_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' }],
      },
    });
    expect((mapper.toCompletion().choices as any)[0].message.tool_calls[0].function.arguments).toBe('{"path":"a"}');
  });

  test("buffers and removes invalid optional Cursor terminal notifications", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const added = mapper.consume({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "item_shell", call_id: "call_shell", name: "run_terminal_command_v2" },
    });
    expect(deltas(added).at(-1)).toEqual({
      tool_calls: [{
        index: 0,
        id: "call_shell",
        type: "function",
        function: { name: "run_terminal_command_v2", arguments: "" },
      }],
    });
    const payload = JSON.stringify({
      command: "bun test",
      notify_on_output: { pattern: "(?!)", reason: "failure" },
    });
    expect(mapper.consume({
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: "item_shell",
      delta: payload,
    })).toEqual([]);
    const done = mapper.consume({
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "item_shell",
      arguments: payload,
    });
    expect(deltas(done).at(-1)).toEqual({
      tool_calls: [{ index: 0, function: { arguments: '{"command":"bun test"}' } }],
    });
    mapper.consume({
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "function_call",
        id: "item_shell",
        call_id: "call_shell",
        name: "run_terminal_command_v2",
        arguments: payload,
      },
    });
    mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    const message = (mapper.toCompletion().choices as any)[0].message;
    expect(message.tool_calls[0].function.arguments).toBe('{"command":"bun test"}');
    expect(message.response_items[0].arguments).toBe('{"command":"bun test"}');
  });

  test("preserves valid Cursor terminal notifications and malformed non-terminal payloads", () => {
    const valid = '{"command":"bun test","notify_on_output":{"pattern":"(^|\\\\n)(fail|error)","reason":"failure"}}';
    expect(repairCursorToolPayload("run_terminal_command_v2", valid)).toBe(valid);
    expect(repairCursorToolPayload(
      "run_terminal_command_v2",
      '{"command":"bun test","notify_on_output":{"pattern":"","reason":""}}',
    )).toBe('{"command":"bun test"}');
    expect(repairCursorToolPayload("read_file", "{not-json")).toBe("{not-json");
  });

  test("reconstructs empty completed output from prior done items", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({ type: "response.output_item.done", item: { type: "message", id: "msg", content: [{ type: "output_text", text: "kept" }] } });
    mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    expect((mapper.toCompletion().choices as any)[0].message.content).toBe("kept");
  });

  test("does not repeat streamed text from the terminal response output", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({ type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "NEXT" });
    mapper.consume({
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text: "NEXT" }] }],
      },
    });
    expect((mapper.toCompletion().choices as any)[0].message.content).toBe("NEXT");
  });

  test("requires an explicit terminal event", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({ type: "response.output_text.delta", item_id: "msg", delta: "partial" });
    expect(() => mapper.assertTerminal()).toThrow("before a terminal response event");
  });

  test("rejects an outputless terminal response as retryable", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    try {
      mapper.assertTerminal();
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("empty_response");
      expect((error as AppError).retryable).toBeTrue();
    }
  });

  test("maps terminal failures to errors", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    expect(() => mapper.consume({ type: "response.failed", response: { error: { message: "bad signature" } } })).toThrow("bad signature");
  });

  test("classifies streamed failures and preserves retry guidance", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    try {
      mapper.consume({
        type: "response.failed",
        response: { error: { code: "rate_limit_exceeded", message: "slow down", retry_after: 2 } },
      });
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(429);
      expect((error as AppError).type).toBe("rate_limit_error");
      expect((error as AppError).retryAfterMs).toBe(2_000);
      expect((error as AppError).retryable).toBeTrue();
    }
  });

  test("does not retry explicit client failures", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    try {
      mapper.consume({ type: "response.failed", status: 400, response: { error: { code: "bad_request", message: "invalid tool" } } });
      throw new Error("expected failure");
    } catch (error) {
      expect((error as AppError).status).toBe(400);
      expect((error as AppError).retryable).toBeFalse();
    }
  });

  test("treats websocket connection limits as retryable transport fallback", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    try {
      mapper.consume({
        type: "response.failed",
        status: 400,
        response: { error: { code: "websocket_connection_limit_reached", message: "connection limit" } },
      });
      throw new Error("expected failure");
    } catch (error) {
      expect((error as AppError).code).toBe("websocket_connection_limit_reached");
      expect((error as AppError).retryable).toBeTrue();
    }
  });

  test("separates distinct reasoning summary sections without splitting deltas", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({ type: "response.reasoning_summary_text.delta", item_id: "rs", summary_index: 0, delta: "first" });
    mapper.consume({ type: "response.reasoning_summary_text.delta", item_id: "rs", summary_index: 0, delta: " section" });
    const second = mapper.consume({ type: "response.reasoning_summary_text.delta", item_id: "rs", summary_index: 1, delta: "second" });
    expect(deltas(second).at(-1)).toEqual({ reasoning_content: "\n\nsecond" });
    mapper.consume({ type: "response.completed", response: { status: "completed" } });
    expect((mapper.toCompletion().choices as any)[0].message.reasoning_content).toBe("first section\n\nsecond");
  });

  test("streams summaries and preserves encrypted response items", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const summary = mapper.consume({
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_1",
      output_index: 0,
      summary_index: 0,
      delta: "Checking context",
    });
    expect(deltas(summary).at(-1)).toEqual({ reasoning_content: "Checking context" });
    mapper.consume({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "reasoning", id: "rs_1", encrypted_content: "gAAAAopaque", summary: [{ type: "summary_text", text: "Checking context" }] },
    });
    mapper.consume({
      type: "response.output_item.done",
      output_index: 1,
      item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "done" }] },
    });
    mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    const message = (mapper.toCompletion().choices as any)[0].message;
    expect(message.reasoning_content).toBe("Checking context");
    expect(message.response_items).toHaveLength(2);
    expect(message.response_items[0].encrypted_content).toBe("gAAAAopaque");
  });

  test("maps tool search calls into executable Chat tool calls", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "tool_search_call", id: "ts_1", call_id: "call_search", execution: "client", arguments: { query: "mail" } },
    });
    expect(deltas(chunks)).toEqual([
      { role: "assistant", content: "" },
      { tool_calls: [{ index: 0, id: "call_search", type: "function", function: { name: "tool_search", arguments: "" } }] },
      { tool_calls: [{ index: 0, function: { arguments: '{"query":"mail"}' } }] },
    ]);
  });

  test("qualifies namespace tools only on the exact namespace boundary", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", call_id: "call_1", namespace: "foo", name: "foobar", arguments: "{}" },
    });
    expect((deltas(chunks)[1]?.tool_calls as any)[0].function.name).toBe("foo__foobar");
  });

  test("keeps server tool searches as typed history without asking Cursor to execute them", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    expect(mapper.consume({
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "tool_search_call", id: "ts_1", execution: "server", arguments: { query: "mail" } },
    })).toEqual([]);
    mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    const completion = mapper.toCompletion() as any;
    expect(completion.choices[0].finish_reason).toBe("stop");
    expect(completion.choices[0].message.tool_calls).toBeUndefined();
    expect(completion.choices[0].message.response_items[0]).toMatchObject({ type: "tool_search_call", execution: "server" });
    expect(completion.choices[0].message.response_items[0].call_id).toBeUndefined();
  });

  test("preserves native web search calls and URL citations without a client tool call", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    expect(mapper.consume({
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "web_search_call",
        id: "ws_1",
        status: "completed",
        action: { type: "search", query: "OpenAI", sources: [{ type: "url", url: "https://openai.com" }] },
      },
    })).toEqual([]);
    mapper.consume({
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 1,
      content_index: 0,
      delta: "OpenAI",
    });
    const messageChunks = mapper.consume({
      type: "response.output_item.done",
      item_id: "msg_1",
      output_index: 1,
      item: {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{
          type: "output_text",
          text: "OpenAI",
          annotations: [{ type: "url_citation", start_index: 0, end_index: 6, url: "https://openai.com", title: "OpenAI" }],
        }],
      },
    });
    expect(deltas(messageChunks).at(-1)).toEqual({
      annotations: [{
        type: "url_citation",
        url_citation: {
          start_index: 0,
          end_index: 6,
          title: "OpenAI",
          url: "https://openai.com",
        },
      }],
    });
    mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    const message = (mapper.toCompletion().choices as any)[0].message;
    expect(message.tool_calls).toBeUndefined();
    expect(message.annotations[0].url_citation.url).toBe("https://openai.com");
    expect(message.response_items[0].type).toBe("web_search_call");
    expect(message.response_items[0].action.sources[0].url).toBe("https://openai.com");
    expect(message.response_items[1].content[0].annotations[0]).toMatchObject({
      type: "url_citation",
      url: "https://openai.com",
    });
  });

  test("maps streamed URL-citation annotation events to Chat annotations", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({
      type: "response.output_text.annotation.added",
      item_id: "msg_1",
      content_index: 0,
      annotation_index: 0,
      annotation: {
        type: "url_citation",
        start_index: 0,
        end_index: 6,
        url: "https://openai.com",
        title: "OpenAI",
      },
    });
    expect(deltas(chunks).at(-1)).toEqual({
      annotations: [{
        type: "url_citation",
        url_citation: {
          start_index: 0,
          end_index: 6,
          title: "OpenAI",
          url: "https://openai.com",
        },
      }],
    });
    mapper.consume({ type: "response.completed", response: { status: "completed", output: [] } });
    expect(((mapper.toCompletion().choices as any)[0].message.annotations)).toHaveLength(1);
  });

  test("maps refusals to Chat refusal semantics while keeping Cursor-visible content", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({ type: "response.refusal.delta", item_id: "msg", content_index: 0, delta: "cannot" });
    expect(deltas(chunks).at(-1)).toEqual({ content: "cannot", refusal: "cannot" });
    mapper.consume({
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", id: "msg", role: "assistant", content: [{ type: "refusal", refusal: "cannot" }] }],
      },
    });
    const message = (mapper.toCompletion().choices as any)[0].message;
    expect(message.content).toBe("cannot");
    expect(message.refusal).toBe("cannot");
  });

  test("preserves cache-write, cache-read, and reasoning usage", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5", wantsUsage: true });
    const chunks = mapper.consume({
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
        usage: {
          input_tokens: 100,
          output_tokens: 30,
          total_tokens: 130,
          input_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
          output_tokens_details: { reasoning_tokens: 20 },
        },
      },
    });
    const expected = {
      prompt_tokens: 100,
      completion_tokens: 30,
      total_tokens: 130,
      prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
      completion_tokens_details: { reasoning_tokens: 20 },
    };
    expect(mapper.toCompletion().usage).toEqual(expected);
    expect(chunks.at(-1)?.usage).toEqual(expected);
  });

  test("maps content-filter incompletion without degrading it to length", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({
      type: "response.incomplete",
      response: { status: "incomplete", incomplete_details: { reason: "content_filter" } },
    });
    expect((chunks.at(-1)?.choices as any)[0].finish_reason).toBe("content_filter");
  });

  test("keeps simultaneous text content indexes distinct", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "A" });
    const done = mapper.consume({ type: "response.output_text.done", output_index: 0, content_index: 1, text: "B" });
    expect(deltas(done).at(-1)).toEqual({ content: "B" });
  });
});
