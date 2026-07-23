import { AppError } from "../errors.ts";
import type { JsonObject } from "../types.ts";

export interface SseOptions {
  firstEventTimeoutMs: number;
  idleEventTimeoutMs: number;
  signal?: AbortSignal;
}

export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  options: SseOptions,
): AsyncGenerator<JsonObject> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawEvent = false;
  let stopped = false;
  let completed = false;
  const abort = () => void reader.cancel(options.signal?.reason).catch(() => {});
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    while (!stopped) {
      const timeout = sawEvent ? options.idleEventTimeoutMs : options.firstEventTimeoutMs;
      const { value, done } = await readWithTimeout(reader, timeout, options.signal);
      if (done) {
        buffer += decoder.decode();
        break;
      }
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });
      const extracted = extractEvents(buffer);
      buffer = extracted.remainder;
      for (const payload of extracted.payloads) {
        sawEvent = true;
        if (payload === "[DONE]") {
          stopped = true;
          break;
        }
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
    throw new AppError(`malformed upstream SSE JSON: ${(error as Error).message}`, 502, "upstream_protocol_error");
  }
}

function extractEvents(buffer: string): { payloads: string[]; remainder: string } {
  const payloads: string[] = [];
  let start = 0;
  while (true) {
    const match = /\r?\n\r?\n/g;
    match.lastIndex = start;
    const separator = match.exec(buffer);
    if (!separator) break;
    const event = buffer.slice(start, separator.index);
    const payload = dataPayload(event);
    if (payload) payloads.push(payload);
    start = separator.index + separator[0].length;
  }
  return { payloads, remainder: buffer.slice(start) };
}

function dataPayload(event: string): string {
  const lines: string[] = [];
  for (const line of event.split(/\r?\n/)) {
    if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
  }
  return lines.join("\n").trim();
}

async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array | undefined }> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel("upstream event timeout").catch(() => {});
      reject(new AppError(`upstream SSE event timeout after ${timeoutMs}ms`, 504, "timeout_error", null, null, true));
    }, timeoutMs);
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
