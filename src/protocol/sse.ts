import { AppError } from "../errors.ts";
import type { JsonObject } from "../types.ts";

export interface SseOptions {
  firstEventTimeoutMs: number;
  idleEventTimeoutMs: number;
  signal?: AbortSignal;
  maxEventBytes?: number;
  maxBufferBytes?: number;
}

const DEFAULT_MAX_EVENT_BYTES = 1024 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  options: SseOptions,
): AsyncGenerator<JsonObject> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const maxEventBytes = options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  let buffer = "";
  let bufferBytes = 0;
  let sawEvent = false;
  let stopped = false;
  let completed = false;
  let deadline = Date.now() + options.firstEventTimeoutMs;
  const abort = () => void reader.cancel(options.signal?.reason).catch(() => {});
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    while (!stopped) {
      const timeoutMs = sawEvent ? options.idleEventTimeoutMs : options.firstEventTimeoutMs;
      const { value, done } = await readWithDeadline(reader, deadline, timeoutMs, options.signal);
      if (done) {
        if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
        try {
          buffer += decoder.decode();
        } catch (error) {
          throw malformedEncoding(error);
        }
        assertWithinLimit(bufferBytes, maxBufferBytes, "buffer");
        assertWithinLimit(bufferBytes, maxEventBytes, "event");
        break;
      }
      if (!value) continue;
      assertWithinLimit(bufferBytes + value.byteLength, maxBufferBytes, "buffer");
      try {
        buffer += decoder.decode(value, { stream: true });
      } catch (error) {
        throw malformedEncoding(error);
      }
      bufferBytes += value.byteLength;
      const extracted = extractEvents(buffer, maxEventBytes);
      buffer = extracted.remainder;
      bufferBytes -= extracted.consumedBytes;
      assertWithinLimit(bufferBytes, maxEventBytes, "event");
      const receivedAt = Date.now();
      for (const payload of extracted.payloads) {
        sawEvent = true;
        if (payload === "[DONE]") {
          stopped = true;
          break;
        }
        deadline = receivedAt + options.idleEventTimeoutMs;
        yield parsePayload(payload);
      }
    }
    if (!stopped && buffer.trim()) {
      const payload = dataPayload(buffer);
      if (payload) {
        if (payload !== "[DONE]") yield parsePayload(payload);
      } else if (!buffer.trimStart().startsWith(":")) {
        throw new AppError("upstream ended with an incomplete SSE event", 502, "upstream_protocol_error", null, null, true);
      }
    }
    completed = true;
  } finally {
    options.signal?.removeEventListener("abort", abort);
    if (stopped || !completed) await reader.cancel(stopped ? "SSE terminal marker received" : "SSE parser stopped").catch(() => {});
    reader.releaseLock();
  }
}

function parsePayload(payload: string): JsonObject {
  try {
    const value = JSON.parse(payload) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("payload is not an object");
    return value as JsonObject;
  } catch (error) {
    throw new AppError(`malformed upstream SSE JSON: ${(error as Error).message}`, 502, "upstream_protocol_error", null, null, true);
  }
}

function extractEvents(buffer: string, maxEventBytes: number): { payloads: string[]; remainder: string; consumedBytes: number } {
  const payloads: string[] = [];
  let start = 0;
  while (true) {
    const match = /\r?\n\r?\n/g;
    match.lastIndex = start;
    const separator = match.exec(buffer);
    if (!separator) break;
    const event = buffer.slice(start, separator.index);
    assertWithinLimit(Buffer.byteLength(event), maxEventBytes, "event");
    const payload = dataPayload(event);
    if (payload) payloads.push(payload);
    start = separator.index + separator[0].length;
  }
  return { payloads, remainder: buffer.slice(start), consumedBytes: Buffer.byteLength(buffer.slice(0, start)) };
}

function dataPayload(event: string): string {
  const lines: string[] = [];
  for (const line of event.split(/\r?\n/)) {
    if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
  }
  return lines.join("\n").trim();
}

function assertWithinLimit(bytes: number, limit: number, kind: "event" | "buffer"): void {
  if (bytes <= limit) return;
  throw new AppError(`upstream SSE ${kind} exceeds ${limit} bytes`, 502, "upstream_protocol_error", null, null, true);
}

function malformedEncoding(error: unknown): AppError {
  return new AppError(
    `malformed upstream SSE encoding: ${error instanceof Error ? error.message : String(error)}`,
    502,
    "upstream_protocol_error",
    null,
    null,
    true,
  );
}

async function readWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array | undefined }> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    const remainingMs = Math.max(0, deadline - Date.now());
    timer = setTimeout(() => {
      const error = new AppError(`upstream SSE event timeout after ${timeoutMs}ms`, 504, "timeout_error", null, null, true);
      reject(error);
      void reader.cancel("upstream event timeout").catch(() => {});
    }, remainingMs);
    if (signal) {
      onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
