import { describe, expect, test } from "bun:test";
import { ChatAccumulator } from "../src/protocol/response.ts";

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

  test("maps terminal failures to errors", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    expect(() => mapper.consume({ type: "response.failed", response: { error: { message: "bad signature" } } })).toThrow("bad signature");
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

  test("maps refusals to visible Chat content without terminal duplication", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = mapper.consume({ type: "response.refusal.delta", item_id: "msg", content_index: 0, delta: "cannot" });
    expect(deltas(chunks).at(-1)).toEqual({ content: "cannot" });
    mapper.consume({
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", id: "msg", role: "assistant", content: [{ type: "refusal", refusal: "cannot" }] }],
      },
    });
    expect((mapper.toCompletion().choices as any)[0].message.content).toBe("cannot");
  });

  test("preserves cache-write, cache-read, and reasoning usage", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5", wantsUsage: true });
    const chunks = mapper.consume({
      type: "response.completed",
      response: {
        status: "completed",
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

  test("keeps simultaneous text content indexes distinct", () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    mapper.consume({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "A" });
    const done = mapper.consume({ type: "response.output_text.done", output_index: 0, content_index: 1, text: "B" });
    expect(deltas(done).at(-1)).toEqual({ content: "B" });
  });
});
