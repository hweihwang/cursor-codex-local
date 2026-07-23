import { describe, expect, test } from "bun:test";
import { isValidEncryptedReasoning, sanitizeReasoningItem, stripInvalidReasoning } from "../src/protocol/reasoning.ts";

function signature(): string {
  const bytes = Buffer.alloc(73);
  bytes[0] = 0x80;
  return bytes.toString("base64url");
}

describe("encrypted reasoning", () => {
  test("accepts a transport-valid Fernet-shaped signature", () => {
    expect(signature().startsWith("gAAAA")).toBe(true);
    expect(isValidEncryptedReasoning(signature())).toBe(true);
  });

  test("removes invalid encrypted content and its bound id", () => {
    expect(sanitizeReasoningItem({ type: "reasoning", id: "reasoning_1", encrypted_content: "bad", summary: [{ text: "summary" }] }))
      .toEqual({ type: "reasoning", summary: [{ text: "summary" }] });
  });

  test("drops an empty invalid reasoning item", () => {
    expect(sanitizeReasoningItem({ type: "reasoning", id: "reasoning_1", encrypted_content: "bad" })).toBeNull();
  });

  test("removes an orphan id when encrypted content is absent", () => {
    expect(sanitizeReasoningItem({ type: "reasoning", id: "reasoning_1", summary: [{ text: "summary" }] }))
      .toEqual({ type: "reasoning", summary: [{ text: "summary" }] });
  });

  test("rejects signatures with transport whitespace", () => {
    expect(isValidEncryptedReasoning(` ${signature()}`)).toBe(false);
    expect(sanitizeReasoningItem({ type: "reasoning", id: "reasoning_1", encrypted_content: `${signature()}\n`, summary: [{ text: "summary" }] }))
      .toEqual({ type: "reasoning", summary: [{ text: "summary" }] });
  });

  test("removes every reasoning item from an invalid-reasoning retry", () => {
    expect(stripInvalidReasoning({
      input: [
        { type: "reasoning", summary: [{ text: "summary only" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
        { type: "reasoning", encrypted_content: signature(), summary: [] },
      ],
    })?.input).toEqual([
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
    ]);
  });
});
