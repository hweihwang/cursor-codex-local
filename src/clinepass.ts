import { createHash } from "node:crypto";
import {
  CLINEPASS_BASE_URL,
  CLINEPASS_KEYCHAIN_SERVICE,
  UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
  UPSTREAM_HEADERS_TIMEOUT_MS,
  UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
} from "./constants.ts";
import { AppError, retryAfterMs, securityHeaders } from "./errors.ts";
import { ChatChunkMapper, mapChatCompletionResponse, toChatCompletionsRequest, type ClinePassConversion } from "./clinepass-convert.ts";
import { encodeDone, encodeSse } from "./protocol/response.ts";
import { parseSse } from "./protocol/sse.ts";
import type { JsonObject } from "./types.ts";

const MAX_UPSTREAM_ERROR_BYTES = 4 * 1024;
const MAX_UPSTREAM_ERROR_MESSAGE = 500;
const MAX_UPSTREAM_NONSTREAM_BYTES = 4 * 1024 * 1024;
const MAX_UPSTREAM_PREFLIGHT_BYTES = 4 * 1024 * 1024;
const MAX_POOL_KEYS = 8;
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1_000;

export interface ClinePassModel {
  publicId: string;
  upstreamId: string;
  displayName: string;
}

export const CLINEPASS_MODELS: ClinePassModel[] = [{
  publicId: "ccl-kimi-k3",
  upstreamId: "cline-pass/kimi-k3",
  displayName: "Kimi K3 (ClinePass)",
}];

export function resolveClinePassModel(value: unknown): ClinePassModel | undefined {
  if (typeof value !== "string") return undefined;
  return CLINEPASS_MODELS.find((model) => model.publicId === value || model.upstreamId === value);
}

export function clinePassModelEntries(): JsonObject[] {
  const created = Math.floor(Date.now() / 1000);
  return CLINEPASS_MODELS.map((model) => ({
    id: model.publicId,
    object: "model",
    created,
    owned_by: "clinepass",
    name: model.displayName,
  }));
}

export interface ClinePassClientOptions {
  /** Single-key shorthand for `pool: new ClinePassPool([apiKey])`. */
  apiKey?: string;
  pool?: ClinePassPool;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  onFailover?: (message: string) => void;
  headersTimeoutMs?: number;
  firstEventTimeoutMs?: number;
  idleEventTimeoutMs?: number;
}

/** Keychain entries: CLINEPASS_API_KEY, CLINEPASS_API_KEY_2, ... up to MAX_POOL_KEYS. */
export function clinePassKeychainServices(): string[] {
  return Array.from({ length: MAX_POOL_KEYS }, (_, index) =>
    index === 0 ? CLINEPASS_KEYCHAIN_SERVICE : `${CLINEPASS_KEYCHAIN_SERVICE}_${index + 1}`);
}

export async function discoverClinePassKeys(read: (service: string) => Promise<string | null>): Promise<string[]> {
  const keys: string[] = [];
  for (const service of clinePassKeychainServices()) {
    const key = await read(service);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

interface PoolEntry {
  key: string;
  index: number;
  cooldownUntil: number;
  dead: boolean;
}

/**
 * Conversation-sticky key pool. A stable identity always lands on the same key so
 * Moonshot's per-account prefix cache keeps working within a conversation; keys
 * are skipped while cooling down after quota errors or removed after auth errors.
 * Cooldowns are in-memory and reset with the proxy.
 */
export class ClinePassPool {
  private readonly entries: PoolEntry[];
  private roundRobin = 0;

  constructor(keys: readonly string[]) {
    if (keys.length === 0) throw new AppError("ClinePass pool requires at least one API key");
    this.entries = keys.map((key, index) => ({ key, index, cooldownUntil: 0, dead: false }));
  }

  get size(): number {
    return this.entries.length;
  }

  acquire(identity: string | null, exclude: ReadonlySet<number>): PoolEntry | null {
    const now = Date.now();
    if (identity) {
      const hash = createHash("sha256").update(identity).digest();
      const start = hash.readUInt32BE(0) % this.entries.length;
      for (let offset = 0; offset < this.entries.length; offset += 1) {
        const entry = this.entries[(start + offset) % this.entries.length]!;
        if (!entry.dead && entry.cooldownUntil <= now && !exclude.has(entry.index)) return entry;
      }
      return null;
    }
    for (let offset = 0; offset < this.entries.length; offset += 1) {
      const entry = this.entries[(this.roundRobin + offset) % this.entries.length]!;
      if (entry.dead || entry.cooldownUntil > now || exclude.has(entry.index)) continue;
      this.roundRobin = (entry.index + 1) % this.entries.length;
      return entry;
    }
    return null;
  }

  hasAvailable(exclude: ReadonlySet<number>): boolean {
    const now = Date.now();
    return this.entries.some((entry) => !entry.dead && entry.cooldownUntil <= now && !exclude.has(entry.index));
  }

  cooldown(index: number, durationMs: number): void {
    const entry = this.entries[index];
    if (entry) entry.cooldownUntil = Math.max(entry.cooldownUntil, Date.now() + Math.max(0, durationMs));
  }

  markDead(index: number): void {
    const entry = this.entries[index];
    if (entry) entry.dead = true;
  }

  /** Earliest cooldown expiry across unavailable keys, for fail-fast Retry-After. */
  nextAvailableAt(exclude: ReadonlySet<number>): number | null {
    const pending = this.entries
      .filter((entry) => !entry.dead && !exclude.has(entry.index) && entry.cooldownUntil > Date.now())
      .map((entry) => entry.cooldownUntil);
    return pending.length ? Math.min(...pending) : null;
  }
}

export class ClinePassClient {
  private readonly pool: ClinePassPool;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onFailover: (message: string) => void;
  private readonly headersTimeoutMs: number;
  private readonly firstEventTimeoutMs: number;
  private readonly idleEventTimeoutMs: number;

  constructor(options: ClinePassClientOptions) {
    const pool = options.pool ?? (options.apiKey ? new ClinePassPool([options.apiKey]) : null);
    if (!pool) throw new AppError("ClinePass client requires apiKey or pool");
    this.pool = pool;
    const environmentBaseUrl = process.env.CLINEPASS_BASE_URL;
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? environmentBaseUrl ?? CLINEPASS_BASE_URL);
    if (
      options.baseUrl === undefined
      && environmentBaseUrl !== undefined
      && baseUrl !== normalizeBaseUrl(CLINEPASS_BASE_URL)
      && process.env.CLINEPASS_ALLOW_UNSAFE_BASE_URL !== "1"
    ) {
      throw new AppError("A non-default CLINEPASS_BASE_URL requires CLINEPASS_ALLOW_UNSAFE_BASE_URL=1");
    }
    this.baseUrl = baseUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onFailover = options.onFailover ?? (() => {});
    this.headersTimeoutMs = options.headersTimeoutMs ?? UPSTREAM_HEADERS_TIMEOUT_MS;
    this.firstEventTimeoutMs = options.firstEventTimeoutMs ?? UPSTREAM_FIRST_EVENT_TIMEOUT_MS;
    this.idleEventTimeoutMs = options.idleEventTimeoutMs ?? UPSTREAM_IDLE_EVENT_TIMEOUT_MS;
  }

  async chatCompletions(
    raw: JsonObject,
    model: ClinePassModel,
    signal: AbortSignal,
    identity: string | null = null,
  ): Promise<{ response: Response; conversion: ClinePassConversion }> {
    const conversion = toChatCompletionsRequest(raw);
    const body = conversion.body;
    body.model = model.upstreamId;
    const payload = JSON.stringify(body);
    const tried = new Set<number>();
    let lastError: AppError | null = null;
    while (tried.size < this.pool.size) {
      const entry = this.pool.acquire(identity, tried);
      if (!entry) break;
      tried.add(entry.index);
      try {
        let response = await fetchWithHeadersTimeout(this.fetchImpl, `${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${entry.key}`,
            "content-type": "application/json",
            accept: body.stream === true ? "text/event-stream" : "application/json",
          },
          body: payload,
          redirect: "error",
        }, signal, this.headersTimeoutMs);
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel("ClinePass redirects are not allowed").catch(() => {});
          throw new AppError("ClinePass redirects are not allowed", 502, "upstream_protocol_error");
        }
        if (!response.ok) throw await upstreamError(response, signal, this.firstEventTimeoutMs);
        response = body.stream === true
          ? await preflightSse(response, signal, this.firstEventTimeoutMs, this.idleEventTimeoutMs, {
            publicModel: model.publicId,
            reverseToolNames: conversion.reverseToolNames,
            customToolNames: conversion.customToolNames,
          })
          : await validateJsonResponse(response, signal, this.firstEventTimeoutMs);
        if (tried.size > 1) this.onFailover(`ClinePass key #${entry.index + 1} serving the request`);
        return { response, conversion };
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        const appError = error instanceof AppError ? error : connectionError(error);
        lastError = appError;
        if (appError.status === 401 || appError.status === 403) {
          this.pool.markDead(entry.index);
          this.onFailover(`ClinePass key #${entry.index + 1} rejected (${appError.status}); removed from the pool`);
          continue;
        }
        if (appError.status === 402 || appError.status === 429) {
          this.pool.cooldown(entry.index, appError.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
          this.onFailover(`ClinePass key #${entry.index + 1} quota-limited; cooling down`);
          continue;
        }
        if (appError.retryable) {
          this.onFailover(`ClinePass key #${entry.index + 1} failed with a retryable ${appError.status}; trying another key`);
          continue;
        }
        throw appError;
      }
    }
    if (this.pool.hasAvailable(new Set())) {
      if (lastError) throw lastError;
      throw new AppError("ClinePass request failed before selecting an API key", 502, "upstream_connection_error", null, null, true);
    }
    const nextAt = this.pool.nextAvailableAt(new Set());
    throw new AppError(
      this.pool.size > 1
        ? `all ${this.pool.size} ClinePass API keys are cooling down or rejected`
        : "the ClinePass API key is cooling down",
      429,
      "rate_limit_error",
      null,
      nextAt === null ? null : Math.max(1_000, nextAt - Date.now()),
      true,
    );
  }
}

export async function clinePassChatCompletion(
  client: ClinePassClient,
  model: ClinePassModel,
  raw: JsonObject,
  clientSignal: AbortSignal,
  identity: string | null = null,
): Promise<Response> {
  const abort = new AbortController();
  const onAbort = () => abort.abort(clientSignal.reason);
  clientSignal.addEventListener("abort", onAbort, { once: true });
  if (clientSignal.aborted) onAbort();
  try {
    const { response: upstream, conversion } = await client.chatCompletions(raw, model, abort.signal, identity);
    const mapperOptions = {
      publicModel: model.publicId,
      reverseToolNames: conversion.reverseToolNames,
      customToolNames: conversion.customToolNames,
    };
    if (raw.stream !== true) {
      const completion = await upstream.json() as JsonObject;
      if (!completion || typeof completion !== "object" || Array.isArray(completion)) {
        throw new AppError("ClinePass returned an invalid completion", 502, "upstream_protocol_error", null, null, true);
      }
      return Response.json(mapChatCompletionResponse(completion, mapperOptions), { headers: securityHeaders() });
    }
    if (!upstream.body) throw new AppError("ClinePass returned an empty stream", 502, "upstream_protocol_error", null, null, true);
    return streamingPassthrough(upstream.body, mapperOptions, abort, () => clientSignal.removeEventListener("abort", onAbort));
  } catch (error) {
    clientSignal.removeEventListener("abort", onAbort);
    throw error;
  }
}

function normalizeBaseUrl(value: string): string {
  let baseUrl: URL;
  try {
    baseUrl = new URL(value);
  } catch {
    throw new AppError("ClinePass base URL must be a valid HTTPS URL");
  }
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new AppError("ClinePass base URL must be an HTTPS URL without credentials, query, or fragment");
  }
  return baseUrl.origin + baseUrl.pathname.replace(/\/+$/, "");
}

async function fetchWithHeadersTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => {
      const reason = signal.reason ?? new DOMException("Aborted", "AbortError");
      controller.abort(reason);
      reject(reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      const error = new AppError(`ClinePass response-header timeout after ${timeoutMs}ms`, 504, "timeout_error", null, null, true);
      controller.abort(error);
      reject(error);
    }, Math.max(0, timeoutMs));
  });
  try {
    return await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      interrupted,
    ]);
  } catch (error) {
    if (controller.signal.reason instanceof AppError) throw controller.signal.reason;
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function validateJsonResponse(response: Response, signal: AbortSignal, timeoutMs: number): Promise<Response> {
  const bytes = await readBoundedBody(
    response.body,
    MAX_UPSTREAM_NONSTREAM_BYTES,
    timeoutMs,
    signal,
    "non-stream response",
  );
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("completion is not an object");
  } catch (error) {
    throw new AppError(
      `ClinePass returned invalid completion JSON: ${error instanceof Error ? error.message : String(error)}`,
      502,
      "upstream_protocol_error",
      null,
      null,
      true,
    );
  }
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function preflightSse(
  response: Response,
  signal: AbortSignal,
  firstEventTimeoutMs: number,
  idleEventTimeoutMs: number,
  mapperOptions: { publicModel: string; reverseToolNames: Map<string, string>; customToolNames: Set<string> },
): Promise<Response> {
  if (!response.body) {
    throw new AppError("ClinePass returned an empty stream", 502, "upstream_protocol_error", null, null, true);
  }
  const events = parseSse(response.body, { firstEventTimeoutMs, idleEventTimeoutMs, signal });
  const mapper = new ChatChunkMapper(mapperOptions);
  const pending: JsonObject[] = [];
  let pendingBytes = 0;
  while (true) {
    const next = await events.next();
    if (next.done) {
      throw new AppError("ClinePass returned an empty stream before output", 502, "upstream_protocol_error", null, null, true);
    }
    pending.push(next.value);
    pendingBytes += Buffer.byteLength(JSON.stringify(next.value));
    if (pendingBytes > MAX_UPSTREAM_PREFLIGHT_BYTES) {
      throw new AppError(
        `ClinePass stream produced more than ${MAX_UPSTREAM_PREFLIGHT_BYTES} bytes before output`,
        502,
        "upstream_protocol_error",
        null,
        null,
        true,
      );
    }
    if (mapper.consume(next.value).some(chatChunkHasOutput)) break;
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const buffered = pending.shift();
        if (buffered) {
          controller.enqueue(encodeSse(buffered));
          return;
        }
        const next = await events.next();
        if (next.done) controller.close();
        else controller.enqueue(encodeSse(next.value));
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await events.return(undefined).catch(() => {});
    },
  }, { highWaterMark: 0 });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function chatChunkHasOutput(chunk: JsonObject): boolean {
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  return choices.some((value) => {
    const choice = value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
    const delta = choice?.delta && typeof choice.delta === "object" && !Array.isArray(choice.delta)
      ? choice.delta as JsonObject
      : null;
    return typeof delta?.content === "string" && delta.content.length > 0
      || typeof delta?.refusal === "string" && delta.refusal.length > 0
      || typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0
      || Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0
      || Array.isArray(delta?.response_items) && delta.response_items.length > 0;
  });
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
  label: string,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + timeoutMs;
  let total = 0;
  let completed = false;
  try {
    while (true) {
      const { value, done } = await readBodyChunk(reader, deadline, timeoutMs, signal);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new AppError(`ClinePass ${label} exceeds ${maxBytes} bytes`, 502, "upstream_protocol_error", null, null, true);
      }
      chunks.push(value);
    }
    completed = true;
  } finally {
    if (!completed) await reader.cancel(`ClinePass ${label} reader stopped`).catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readBodyChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array | undefined }> {
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new AppError(`ClinePass response body timeout after ${timeoutMs}ms`, 504, "timeout_error", null, null, true);
      reject(error);
      void reader.cancel("upstream response body timeout").catch(() => {});
    }, Math.max(0, deadline - Date.now()));
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), interrupted]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function connectionError(error: unknown): AppError {
  const detail = error instanceof Error ? error.message : String(error);
  return new AppError(`ClinePass connection failed: ${detail}`, 502, "upstream_connection_error", null, null, true);
}

function streamingPassthrough(
  upstreamBody: ReadableStream<Uint8Array>,
  mapperOptions: { publicModel: string; reverseToolNames: Map<string, string>; customToolNames: Set<string> },
  abort: AbortController,
  cleanup: () => void,
): Response {
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      keepalive = setInterval(() => controller.enqueue(new TextEncoder().encode(": keepalive\n\n")), 15_000);
      try {
        const mapper = new ChatChunkMapper(mapperOptions);
        for await (const event of parseSse(upstreamBody, {
          firstEventTimeoutMs: UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
          idleEventTimeoutMs: UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
          signal: abort.signal,
        })) {
          for (const chunk of mapper.consume(event)) controller.enqueue(encodeSse(chunk));
        }
        for (const chunk of mapper.finish()) controller.enqueue(encodeSse(chunk));
        controller.enqueue(encodeDone());
      } catch (error) {
        if (!cancelled) {
          const appError = error instanceof AppError
            ? error
            : new AppError(error instanceof Error ? error.message : String(error));
          controller.enqueue(encodeSse({ error: { message: appError.message, type: appError.type, code: appError.code } }));
          controller.enqueue(encodeDone());
        }
      } finally {
        if (keepalive) clearInterval(keepalive);
        cleanup();
        if (!cancelled) controller.close();
      }
    },
    cancel(reason) {
      cancelled = true;
      if (keepalive) clearInterval(keepalive);
      abort.abort(reason);
      cleanup();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      ...securityHeaders(),
      "cache-control": "no-cache, no-transform",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    },
  });
}

async function upstreamError(response: Response, signal: AbortSignal, timeoutMs: number): Promise<AppError> {
  let text = "";
  try {
    const bytes = await readBoundedBody(response.body, MAX_UPSTREAM_ERROR_BYTES, timeoutMs, signal, "error response");
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    // The HTTP status and Retry-After remain authoritative when its detail body is unusable.
  }
  let message = `ClinePass returned HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(text) as JsonObject;
    const error = parsed?.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? parsed.error as JsonObject
      : null;
    if (typeof error?.message === "string" && error.message.trim()) message = error.message;
  } catch {
    // Keep the HTTP status fallback message.
  }
  const type = response.status === 401 || response.status === 403 ? "authentication_error"
    : response.status === 429 ? "rate_limit_error"
      : response.status >= 500 ? "server_error" : "invalid_request_error";
  return new AppError(
    message.slice(0, MAX_UPSTREAM_ERROR_MESSAGE),
    response.status,
    type,
    null,
    retryAfterMs(response.headers),
    response.status === 408 || response.status === 409 || response.status === 425 || response.status === 429 || response.status >= 500,
  );
}
