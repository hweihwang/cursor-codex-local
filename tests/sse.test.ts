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

  test("does not treat an abort-driven reader EOF as a completed stream", async () => {
    const abort = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"started"}\n\n'));
      },
    });
    const events = parseSse(stream, {
      firstEventTimeoutMs: 100,
      idleEventTimeoutMs: 100,
      signal: abort.signal,
    });
    expect((await events.next()).done).toBeFalse();
    abort.abort(new DOMException("Aborted", "AbortError"));
    await expect(events.next()).rejects.toMatchObject({ name: "AbortError" });
  });

  test("uses an absolute first-event deadline despite trickled bytes", async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode("d"));
        timer = setInterval(() => controller.enqueue(encoder.encode("x")), 4);
      },
      cancel() {
        if (timer) clearInterval(timer);
      },
    });
    const startedAt = Date.now();
    await expect(async () => {
      for await (const _ of parseSse(stream, { firstEventTimeoutMs: 25, idleEventTimeoutMs: 25 })) void _;
    }).toThrow("event timeout after 25ms");
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  test("bounds individual SSE events", async () => {
    const stream = fragmented([`data: {"value":"${"x".repeat(64)}"}\n\n`]);
    await expect(async () => {
      for await (const _ of parseSse(stream, {
        firstEventTimeoutMs: 100,
        idleEventTimeoutMs: 100,
        maxEventBytes: 32,
        maxBufferBytes: 256,
      })) void _;
    }).toThrow("SSE event exceeds 32 bytes");
  });

  test("bounds the pending SSE buffer before an event arrives", async () => {
    const stream = fragmented(["data: ", "x".repeat(64)]);
    await expect(async () => {
      for await (const _ of parseSse(stream, {
        firstEventTimeoutMs: 100,
        idleEventTimeoutMs: 100,
        maxEventBytes: 256,
        maxBufferBytes: 32,
      })) void _;
    }).toThrow("SSE buffer exceeds 32 bytes");
  });
});
