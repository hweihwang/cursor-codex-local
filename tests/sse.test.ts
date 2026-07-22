import { describe, expect, test } from "bun:test";
import { parseSse } from "../src/protocol/sse.ts";

function fragmented(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

describe("SSE parser", () => {
  test("handles CRLF, arbitrary fragmentation and multiline data", async () => {
    const stream = fragmented([
      ": keep", "alive\r\n\r\n",
      "data: {\"type\":\"response.created\",\r\n",
      "data: \"response\":{}}\r\n\r\n",
      "data: [DONE]\r\n\r\n",
    ]);
    const events = [];
    for await (const event of parseSse(stream, { firstEventTimeoutMs: 100, idleEventTimeoutMs: 100 })) events.push(event);
    expect(events).toEqual([{ type: "response.created", response: {} }]);
  });

  test("parses a final event without a trailing blank line", async () => {
    const stream = fragmented(["data: {\"type\":\"response.completed\"}"]);
    const events = [];
    for await (const event of parseSse(stream, { firstEventTimeoutMs: 100, idleEventTimeoutMs: 100 })) events.push(event);
    expect(events).toHaveLength(1);
  });

  test("rejects malformed JSON", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {bad}\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(async () => {
      for await (const _ of parseSse(stream, { firstEventTimeoutMs: 100, idleEventTimeoutMs: 100 })) void _;
    }).toThrow("malformed upstream SSE JSON");
    expect(cancelled).toBeTrue();
  });
});
