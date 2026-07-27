import { describe, expect, test } from "bun:test";
import { ConversationStateStore, inputPrefixFingerprints } from "../src/conversation-state.ts";

const installationId = "11111111-1111-4111-8111-111111111111";
const promptCacheKey = "conversation-1";
const common = {
  model: "gpt-5.5",
  instructions: "Use tools.",
  tools: [{ type: "function", name: "read_file", parameters: { type: "object" } }],
  tool_choice: "auto",
  parallel_tool_calls: true,
};

describe("conversation state", () => {
  test("replays encrypted reasoning at exact tool and assistant anchors", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({
      ...common,
      client_metadata: { session_id: "spoofed", feature: "enabled", unicode: "café🚀" },
      input: [user("inspect")],
    }, promptCacheKey, installationId);
    expect(first.turnState).toBeNull();
    const firstMetadata = first.body.client_metadata as any;
    expect(firstMetadata.session_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(firstMetadata.thread_id).toBe(firstMetadata.session_id);
    expect(firstMetadata.turn_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(firstMetadata["x-codex-turn-metadata"]).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(firstMetadata["x-codex-turn-metadata"])).toMatchObject({
      installation_id: installationId,
      session_id: firstMetadata.session_id,
      thread_id: firstMetadata.thread_id,
      turn_id: firstMetadata.turn_id,
      request_kind: "turn",
      feature: "enabled",
      unicode: "café🚀",
    });
    expect(firstMetadata.feature).toBeUndefined();

    store.captureTurnState(first.scope, "turn-state-1");
    store.record(first.scope, [
      reasoning(1),
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
    ]);

    const second = store.prepare({
      ...common,
      tools: [...common.tools, { type: "function", name: "write_file", parameters: { type: "object" } }],
      input: [
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
        { type: "function_call_output", call_id: "call_1", output: "contents" },
      ],
    }, promptCacheKey, installationId);
    expect(second.turnState).toBe("turn-state-1");
    expect((second.body.client_metadata as any).turn_id).toBe(firstMetadata.turn_id);
    expect((second.body.input as any[]).map((item) => item.type)).toEqual([
      "message", "reasoning", "function_call", "function_call_output",
    ]);
    expect((second.body.input as any[])[1]).toEqual({
      type: "reasoning",
      encrypted_content: signature(1),
      summary: [{ type: "summary_text", text: "step 1" }],
    });

    store.record(second.scope, [
      reasoning(2),
      { type: "message", id: "msg_2", role: "assistant", content: [{ type: "output_text", text: "done" }] },
    ]);
    const third = store.prepare({
      ...common,
      tools: [{ type: "function", name: "other_tool", parameters: { type: "object" } }],
      input: [
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
        { type: "function_call_output", call_id: "call_1", output: "contents" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
        user("continue"),
      ],
    }, promptCacheKey, installationId);
    expect(third.turnState).toBeNull();
    expect((third.body.client_metadata as any).turn_id).not.toBe(firstMetadata.turn_id);
    expect((third.body.input as any[]).map((item) => item.type)).toEqual([
      "message", "reasoning", "function_call", "function_call_output", "reasoning", "message", "message",
    ]);
    expect((third.body.input as any[])[4].encrypted_content).toBe(signature(2));
  });

  test("does not duplicate reasoning already returned by a capable Chat client", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.record(first.scope, [
      reasoning(1),
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
    ]);
    const next = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "reasoning", encrypted_content: signature(1), summary: [] },
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }, promptCacheKey, installationId);
    expect((next.body.input as any[]).filter((item) => item.type === "reasoning")).toHaveLength(1);
  });

  test("replaces visible Chat reasoning with cached encrypted reasoning before assistant output", () => {
    const store = new ConversationStateStore();
    const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.record(first.scope, [reasoning(1), assistant]);

    const next = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "reasoning", summary: [{ type: "summary_text", text: "step 1" }] },
        assistant,
        user("continue"),
      ],
    }, promptCacheKey, installationId);

    const input = next.body.input as any[];
    expect(input.map((item) => item.type)).toEqual(["message", "reasoning", "message", "message"]);
    expect(input[1]).toEqual({
      type: "reasoning",
      encrypted_content: signature(1),
      summary: [{ type: "summary_text", text: "step 1" }],
    });
  });

  test("isolates state by model and prompt-cache key", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.captureTurnState(first.scope, "turn-state-1");
    const other = store.prepare({ ...common, input: [user("inspect")] }, "conversation-2", installationId);
    expect(other.turnState).toBeNull();
  });

  test("does not let a stale scope clear a newer turn state", () => {
    const store = new ConversationStateStore();
    const older = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    const newer = store.prepare({
      ...common,
      input: [user("inspect"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }, user("next")],
    }, promptCacheKey, installationId);
    store.captureTurnState(newer.scope, "newer-state");
    store.clearTurnState(older.scope);

    const continuation = store.prepare({
      ...common,
      input: [user("inspect"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }, user("next")],
    }, promptCacheKey, installationId);
    expect(continuation.turnState).toBe("newer-state");
  });

  test("does not let an older request for the same turn clear newer state", () => {
    const store = new ConversationStateStore();
    const older = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    const newer = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.captureTurnState(newer.scope, "newer-state");
    store.clear(older.scope);
    store.clearTurnState(older.scope);

    const continuation = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    expect(continuation.turnState).toBe("newer-state");
  });

  test("keeps replay overnight without retaining stale turn routing", () => {
    let now = 0;
    const store = new ConversationStateStore(() => now);
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.captureTurnState(first.scope, "sticky");
    store.record(first.scope, [
      reasoning(1),
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
    ]);

    now = 12 * 60 * 60 * 1_000;
    const overnight = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }, promptCacheKey, installationId);
    expect(overnight.turnState).toBeNull();
    expect((overnight.body.input as any[]).some((item) => item.encrypted_content === signature(1))).toBeTrue();

    now += 24 * 60 * 60 * 1_000 + 1;
    const expired = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }, promptCacheKey, installationId);
    expect((expired.body.input as any[]).some((item) => item.type === "reasoning")).toBeFalse();
  });

  test("keeps replay anchors stable when Responses Lite context tools change", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({
      model: "gpt-current",
      input: [
        { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "old" }] },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "instructions" }] },
        user("inspect"),
      ],
    }, promptCacheKey, installationId);
    store.captureTurnState(first.scope, "sticky-lite");
    store.record(first.scope, [
      reasoning(1),
      { type: "function_call", call_id: "call_1", name: "old", arguments: "{}" },
    ]);
    const second = store.prepare({
      model: "gpt-current",
      input: [
        { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "new" }] },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "updated" }] },
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "old", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }, promptCacheKey, installationId);
    expect(second.turnState).toBe("sticky-lite");
    expect((second.body.input as any[]).map((item) => item.type)).toEqual([
      "additional_tools", "message", "message", "reasoning", "function_call", "function_call_output",
    ]);
  });

  test("does not insert the same encrypted reasoning at multiple anchors", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.record(first.scope, [
      reasoning(1),
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
    ]);
    const second = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }, promptCacheKey, installationId);
    store.record(second.scope, [
      reasoning(1),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
    ]);
    const third = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
        user("continue"),
      ],
    }, promptCacheKey, installationId);
    expect((third.body.input as any[]).filter((item) => item.type === "reasoning")).toHaveLength(1);
  });

  test("does not guess between encrypted branches with the same visible response", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
    store.record(first.scope, [reasoning(1), assistant]);
    store.record(first.scope, [reasoning(2), assistant]);

    const next = store.prepare({
      ...common,
      input: [user("inspect"), assistant, user("continue")],
    }, promptCacheKey, installationId);
    expect((next.body.input as any[]).filter((item) => item.type === "reasoning")).toHaveLength(0);
  });

  test("does not resurrect a stopped tool call without its output", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.record(first.scope, [
      reasoning(1),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will inspect it." }] },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
    ]);

    const stopped = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will inspect it." }] },
        user("continue without the tool"),
      ],
    }, promptCacheKey, installationId);

    expect((stopped.body.input as any[]).map((item) => item.type)).toEqual(["message", "message", "message"]);
  });

  test("replays native server web-search history without creating a client tool call", () => {
    const store = new ConversationStateStore();
    const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: "result" }] };
    const first = store.prepare({ ...common, input: [user("search")] }, promptCacheKey, installationId);
    store.record(first.scope, [
      reasoning(1),
      {
        type: "web_search_call",
        id: "ws_1",
        status: "completed",
        action: { type: "search", query: "OpenAI", sources: [{ type: "url", url: "https://openai.com" }] },
      },
      assistant,
    ]);
    const next = store.prepare({
      ...common,
      input: [user("search"), assistant, user("continue")],
    }, promptCacheKey, installationId);
    const replayed = next.body.input as any[];
    expect(replayed.map((item) => item.type)).toEqual([
      "message", "reasoning", "web_search_call", "message", "message",
    ]);
    expect(replayed[2].action.sources[0].url).toBe("https://openai.com");
  });

  test("replays bounded opaque reasoning captured from upstream", () => {
    const store = new ConversationStateStore();
    const first = store.prepare({ ...common, input: [user("inspect")] }, promptCacheKey, installationId);
    store.record(first.scope, [
      { type: "reasoning", id: "rs_future", encrypted_content: "future-format:v2:opaque", summary: [] },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
    ]);
    const next = store.prepare({
      ...common,
      input: [
        user("inspect"),
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    }, promptCacheKey, installationId);
    expect((next.body.input as any[])[1].encrypted_content).toBe("future-format:v2:opaque");
  });

  test("serializes each item exactly once while hashing every input prefix", () => {
    let serializations = 0;
    const input = Array.from({ length: 160 }, (_, index) => ({
      type: "message",
      role: "user",
      content: index,
      toJSON() {
        serializations += 1;
        return { type: "message", role: "user", content: index };
      },
    }));
    expect(inputPrefixFingerprints(input)).toHaveLength(input.length + 1);
    expect(serializations).toBe(input.length);
  });
});

function user(text: string): Record<string, unknown> {
  return { type: "message", role: "user", content: [{ type: "input_text", text }] };
}

function reasoning(seed: number): Record<string, unknown> {
  return {
    type: "reasoning",
    id: `rs_${seed}`,
    encrypted_content: signature(seed),
    summary: [{ type: "summary_text", text: `step ${seed}` }],
  };
}

function signature(seed: number): string {
  const bytes = Buffer.alloc(73);
  bytes[0] = 0x80;
  bytes[20] = seed;
  return bytes.toString("base64url");
}
