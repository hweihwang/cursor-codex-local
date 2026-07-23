import { describe, expect, test } from "bun:test";
import { ConversationIdentityStore } from "../src/conversation-identity.ts";

describe("fallback conversation identity", () => {
  test("follows an extending history without using a shared user as the identity", () => {
    const store = new ConversationIdentityStore();
    const first = store.resolve({ user: "shared-user", messages: [{ role: "user", content: "inspect" }] }, "model");
    const next = store.resolve({
      user: "shared-user",
      messages: [
        { role: "user", content: "inspect" },
        { role: "assistant", content: "done" },
        { role: "user", content: "continue" },
      ],
    }, "model");
    expect(next).toBe(first);
    expect(first).not.toBe("shared-user");
  });

  test("does not collapse identical first prompts into one identity", () => {
    const store = new ConversationIdentityStore();
    const request = { user: "shared-user", messages: [{ id: "message-1", role: "user", content: "same opening" }] };
    expect(store.resolve(request, "model")).not.toBe(store.resolve(request, "model"));
  });

  test("survives a rewritten first turn when a tool anchor remains", () => {
    const store = new ConversationIdentityStore();
    const first = store.resolve({ messages: [{ role: "user", content: "old prompt" }] }, "model");
    const toolTurn = store.resolve({
      messages: [
        { role: "user", content: "old prompt" },
        { role: "assistant", tool_calls: [{ id: "call_unique", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_unique", content: "result" },
      ],
    }, "model");
    const rewritten = store.resolve({
      messages: [
        { role: "user", content: "edited prompt" },
        { role: "assistant", tool_calls: [{ id: "call_unique", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_unique", content: "result" },
        { role: "user", content: "continue" },
      ],
    }, "model");
    expect(toolTurn).toBe(first);
    expect(rewritten).toBe(first);
  });

  test("survives a rewritten first turn when a response-item anchor remains", () => {
    const store = new ConversationIdentityStore();
    const first = store.resolve({ messages: [{ role: "user", content: "old prompt" }] }, "model");
    const responseItem = {
      type: "message",
      id: "msg_1234567890123456",
      role: "assistant",
      content: [{ type: "output_text", text: "done" }],
    };
    expect(store.resolve({
      messages: [
        { role: "user", content: "old prompt" },
        { role: "assistant", content: "done", response_items: [responseItem] },
      ],
    }, "model")).toBe(first);
    expect(store.resolve({
      messages: [
        { role: "user", content: "edited prompt" },
        { role: "assistant", content: "done", response_items: [responseItem] },
        { role: "user", content: "continue" },
      ],
    }, "model")).toBe(first);
  });

  test("keeps fallback identity overnight and expires it after 24 idle hours", () => {
    let now = 0;
    const store = new ConversationIdentityStore(() => now);
    const first = store.resolve({ messages: [{ role: "user", content: "start" }] }, "model");
    now = 12 * 60 * 60 * 1_000;
    expect(store.resolve({
      messages: [
        { role: "user", content: "start" },
        { role: "assistant", content: "done" },
        { role: "user", content: "continue" },
      ],
    }, "model")).toBe(first);

    now += 24 * 60 * 60 * 1_000 + 1;
    expect(store.resolve({
      messages: [
        { role: "user", content: "start" },
        { role: "assistant", content: "done" },
        { role: "user", content: "continue again" },
      ],
    }, "model")).not.toBe(first);
  });
});
