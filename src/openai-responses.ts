import { ApiCredentialPool } from "./api-credential-pool.ts";
import {
  UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
  UPSTREAM_HEADERS_TIMEOUT_MS,
  UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
} from "./constants.ts";
import { AppError, retryAfterMs } from "./errors.ts";
import { encodeSse, responseEventError } from "./protocol/response.ts";
import { parseSse } from "./protocol/sse.ts";
import { MAX_UPSTREAM_FRAME_BYTES, MAX_UPSTREAM_RESPONSE_BYTES } from "./responses-websocket.ts";
import type { JsonObject, UpstreamAttemptOutcome, UpstreamAttemptTelemetry } from "./types.ts";
import type { UpstreamRequest, UpstreamTransport } from "./upstream.ts";

const DEFAULT_COOLDOWN_MS = 15 * 60 * 1_000;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_PREOUTPUT_BYTES = 4 * 1024 * 1024;

export interface OpenAIResponsesUpstreamOptions {
  baseUrl: string;
  pool: ApiCredentialPool;
  fetchImpl?: typeof fetch;
  headersTimeoutMs?: number;
  firstEventTimeoutMs?: number;
  idleEventTimeoutMs?: number;
  onFailover?: (message: string) => void;
}

/** Standard bearer-authenticated HTTP Responses transport with provider-local pooling. */
export class OpenAIResponsesUpstream implements UpstreamTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly headersTimeoutMs: number;
  private readonly firstEventTimeoutMs: number;
  private readonly idleEventTimeoutMs: number;
  private readonly onFailover: (message: string) => void;

  constructor(private readonly options: OpenAIResponsesUpstreamOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.headersTimeoutMs = options.headersTimeoutMs ?? UPSTREAM_HEADERS_TIMEOUT_MS;
    this.firstEventTimeoutMs = options.firstEventTimeoutMs ?? UPSTREAM_FIRST_EVENT_TIMEOUT_MS;
    this.idleEventTimeoutMs = options.idleEventTimeoutMs ?? UPSTREAM_IDLE_EVENT_TIMEOUT_MS;
    this.onFailover = options.onFailover ?? (() => {});
  }

  get availableCredentials(): number {
    return this.options.pool.usableCount;
  }

  get totalCredentials(): number {
    return this.options.pool.size;
  }

  async start(request: UpstreamRequest): Promise<Response> {
    const requestStartedAt = performance.now();
    const identity = request.credentialAffinityKey === undefined
      ? request.promptCacheKey || null
      : request.credentialAffinityKey;
    const payload = JSON.stringify(request.body);
    const tried = new Set<number>();
    let lastError: AppError | null = null;
    while (tried.size < this.options.pool.size) {
      const credential = this.options.pool.acquire(identity, tried);
      if (!credential) break;
      tried.add(credential.index);
      const attemptStartedAt = performance.now();
      try {
        let response = await fetchWithTimeout(
          this.fetchImpl,
          `${this.options.baseUrl}/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${credential.key}`,
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: payload,
            redirect: "error",
          },
          request.signal,
          this.headersTimeoutMs,
        );
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel("Responses redirects are not allowed").catch(() => {});
          throw new AppError("Responses provider redirects are not allowed", 502, "upstream_protocol_error");
        }
        if (!response.ok) throw await upstreamError(response, request.signal, this.firstEventTimeoutMs);
        response = await preflightSse(response, request.signal, this.firstEventTimeoutMs, this.idleEventTimeoutMs);
        request.onDiagnostics?.({
          transport: "http",
          cacheMode: request.body.prompt_cache_retention === "24h"
            ? "retention-24h"
            : request.body.prompt_cache_retention === "in_memory"
              ? "retention-memory"
              : request.body.prompt_cache_key ? "key-only" : "off",
          cacheFallback: false,
          responsesLiteHeader: false,
          turnStateReused: false,
          previousResponseReused: false,
          websocketContinuation: null,
          httpFallbackReason: null,
        });
        if (tried.size > 1) notifyFailover(this.onFailover, `credential ${credential.label ?? credential.id} is serving the request`);
        notifyAttempt(request.onAttempt, responsesAttempt({
          attempt: tried.size,
          credentialPosition: credential.index + 1,
          requestStartedAt,
          attemptStartedAt,
          status: response.status,
          outcome: "succeeded",
          retryAfterMs: null,
        }));
        return response;
      } catch (error) {
        if (request.signal?.aborted) {
          notifyAttempt(request.onAttempt, responsesAttempt({
            attempt: tried.size,
            credentialPosition: credential.index + 1,
            requestStartedAt,
            attemptStartedAt,
            status: null,
            outcome: "aborted",
            retryAfterMs: null,
          }));
          throw request.signal.reason ?? error;
        }
        const appError = error instanceof AppError
          ? error
          : new AppError(`Responses provider connection failed: ${errorMessage(error)}`, 502, "upstream_connection_error", null, null, true);
        notifyAttempt(request.onAttempt, responsesAttempt({
          attempt: tried.size,
          credentialPosition: credential.index + 1,
          requestStartedAt,
          attemptStartedAt,
          status: appError.status,
          outcome: responsesAttemptOutcome(appError),
          retryAfterMs: appError.retryAfterMs,
        }));
        lastError = appError;
        if (appError.status === 401 || appError.status === 403) {
          this.options.pool.markDead(credential.index);
          notifyFailover(this.onFailover, `credential ${credential.label ?? credential.id} was rejected and removed from the process pool`);
          continue;
        }
        if (appError.status === 402 || appError.status === 429) {
          this.options.pool.cooldown(credential.index, appError.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
          notifyFailover(this.onFailover, `credential ${credential.label ?? credential.id} is cooling down`);
          continue;
        }
        if (appError.retryable) continue;
        throw appError;
      }
    }
    if (this.options.pool.hasAvailable(new Set())) {
      throw lastError ?? new AppError("Responses request failed before selecting a credential", 502, "upstream_connection_error", null, null, true);
    }
    const nextAt = this.options.pool.nextAvailableAt(new Set());
    throw new AppError(
      this.options.pool.size > 1
        ? `all ${this.options.pool.size} provider credentials are cooling down or rejected`
        : "the provider credential is cooling down or rejected",
      429,
      "rate_limit_error",
      null,
      nextAt === null ? null : Math.max(1_000, nextAt - Date.now()),
      true,
    );
  }
}

async function preflightSse(
  response: Response,
  signal: AbortSignal | undefined,
  firstEventTimeoutMs: number,
  idleEventTimeoutMs: number,
): Promise<Response> {
  if (!response.body) throw new AppError("Responses provider returned an empty stream", 502, "upstream_protocol_error", null, null, true);
  const events = parseSse(response.body, {
    firstEventTimeoutMs,
    idleEventTimeoutMs,
    maxEventBytes: MAX_UPSTREAM_FRAME_BYTES,
    maxBufferBytes: MAX_UPSTREAM_RESPONSE_BYTES,
    ...(signal ? { signal } : {}),
  });
  const pending: JsonObject[] = [];
  let pendingBytes = 0;
  try {
    while (true) {
      const next = await events.next();
      if (next.done) {
        throw new AppError("Responses provider returned an empty stream before output", 502, "upstream_protocol_error", null, null, true);
      }
      pending.push(next.value);
      pendingBytes += Buffer.byteLength(JSON.stringify(next.value));
      if (pendingBytes > MAX_PREOUTPUT_BYTES) {
        throw new AppError(
          `Responses provider produced more than ${MAX_PREOUTPUT_BYTES} bytes before output`,
          502,
          "upstream_protocol_error",
          null,
          null,
          true,
        );
      }
      if (responsesEventIsFailure(next.value)) throw responseEventError(next.value);
      if (next.value.type === "response.completed" && !completedResponseHasOutput(next.value)) {
        throw new AppError("upstream response contained no output", 502, "upstream_protocol_error", "empty_response", null, true);
      }
      if (responsesEventCanExposeOutput(next.value) || responsesEventIsTerminal(next.value)) break;
    }
  } catch (error) {
    await events.return(undefined).catch(() => {});
    throw error;
  }
  let pendingIndex = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (pendingIndex < pending.length) {
          controller.enqueue(encodeSse(pending[pendingIndex++]!));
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

function completedResponseHasOutput(event: JsonObject): boolean {
  const response = event.response && typeof event.response === "object" && !Array.isArray(event.response)
    ? event.response as JsonObject
    : null;
  return Array.isArray(response?.output) && response.output.some((item) => {
    return !!item && typeof item === "object" && !Array.isArray(item)
      && typeof (item as JsonObject).type === "string" && ((item as JsonObject).type as string).length > 0;
  });
}

function responsesEventCanExposeOutput(event: JsonObject): boolean {
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "response.output_item.added" || type === "response.output_item.done") {
    const item = event.item && typeof event.item === "object" && !Array.isArray(event.item) ? event.item as JsonObject : null;
    if (!item) return false;
    if (item.type === "function_call" || item.type === "custom_tool_call" || (item.type === "tool_search_call" && item.execution === "client")) {
      return typeof item.name === "string" && item.name.length > 0
        && (typeof item.call_id === "string" && item.call_id.length > 0 || typeof item.id === "string" && item.id.length > 0);
    }
    if (type !== "response.output_item.done") return false;
    const parts = [
      ...(Array.isArray(item.content) ? item.content : []),
      ...(Array.isArray(item.summary) ? item.summary : []),
    ];
    return parts.some((part) => part && typeof part === "object" && !Array.isArray(part)
      && typeof (part as JsonObject).text === "string" && ((part as JsonObject).text as string).length > 0);
  }
  if (
    type === "response.output_text.delta"
    || type === "response.refusal.delta"
    || type === "response.reasoning_summary_text.delta"
    || type === "response.reasoning_text.delta"
  ) return typeof event.delta === "string" && event.delta.length > 0;
  if (
    type === "response.output_text.done"
    || type === "response.reasoning_summary_text.done"
    || type === "response.reasoning_text.done"
  ) return typeof event.text === "string" && event.text.length > 0;
  if (type === "response.refusal.done") {
    return typeof event.refusal === "string" && event.refusal.length > 0
      || typeof event.text === "string" && event.text.length > 0;
  }
  return false;
}

function responsesEventIsFailure(event: JsonObject): boolean {
  return event.type === "response.failed" || event.type === "response.cancelled" || event.type === "error";
}

function responsesEventIsTerminal(event: JsonObject): boolean {
  return event.type === "response.completed"
    || event.type === "response.incomplete"
    || event.type === "response.failed"
    || event.type === "response.cancelled"
    || event.type === "error";
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Response> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new AppError(
    `Responses provider response-header timeout after ${timeoutMs}ms`,
    504,
    "timeout_error",
    null,
    null,
    true,
  )), Math.max(0, timeoutMs));
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.reason instanceof AppError) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function upstreamError(response: Response, signal: AbortSignal | undefined, timeoutMs: number): Promise<AppError> {
  let bytes: Uint8Array<ArrayBufferLike> = new Uint8Array();
  try {
    bytes = await readBounded(response.body, MAX_ERROR_BYTES, timeoutMs, signal);
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    // The HTTP status and Retry-After remain authoritative when its detail body is unusable.
  }
  let message = `${response.status} ${response.statusText}`.trim();
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as JsonObject;
    const error = value.error && typeof value.error === "object" && !Array.isArray(value.error)
      ? value.error as JsonObject
      : value;
    if (typeof error.message === "string" && error.message.trim()) message = error.message.trim().slice(0, 500);
  } catch {
    const text = new TextDecoder().decode(bytes).trim();
    if (text) message = text.slice(0, 500);
  }
  const status = response.status;
  const type = status === 401 || status === 403 ? "authentication_error"
    : status === 402 || status === 429 ? "rate_limit_error"
      : status >= 500 ? "server_error" : "invalid_request_error";
  return new AppError(message, status, type, null, retryAfterMs(response.headers), isRetryableStatus(status));
}

async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  maximum: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + timeoutMs;
  let length = 0;
  let completed = false;
  try {
    while (true) {
      const { value, done } = await readBodyChunk(reader, deadline, timeoutMs, signal);
      if (done) break;
      if (!value) continue;
      length += value.byteLength;
      if (length > maximum) {
        throw new AppError(`Responses provider error body exceeds ${maximum} bytes`, 502, "upstream_protocol_error", null, null, true);
      }
      chunks.push(value);
    }
    completed = true;
  } finally {
    if (!completed) await reader.cancel("Responses provider error body reader stopped").catch(() => {});
    reader.releaseLock();
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

async function readBodyChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ done: boolean; value?: Uint8Array | undefined }> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new AppError(`Responses provider response body timeout after ${timeoutMs}ms`, 504, "timeout_error", null, null, true);
      reject(error);
      void reader.cancel("upstream response body timeout").catch(() => {});
    }, Math.max(0, deadline - Date.now()));
    if (signal) {
      onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([reader.read(), interrupted]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notifyFailover(observer: (message: string) => void, message: string): void {
  try {
    observer(message);
  } catch {
    // Observability must not alter provider failover.
  }
}

function responsesAttempt(options: {
  attempt: number;
  credentialPosition: number;
  requestStartedAt: number;
  attemptStartedAt: number;
  status: number | null;
  outcome: UpstreamAttemptOutcome;
  retryAfterMs: number | null;
}): UpstreamAttemptTelemetry {
  return {
    attempt: options.attempt,
    transport: "http",
    credentialPosition: options.credentialPosition,
    startedMs: Math.max(0, Math.round(options.attemptStartedAt - options.requestStartedAt)),
    elapsedMs: Math.max(0, Math.round(performance.now() - options.attemptStartedAt)),
    status: options.status,
    outcome: options.outcome,
    retryAfterMs: options.retryAfterMs,
  };
}

function responsesAttemptOutcome(error: AppError): UpstreamAttemptOutcome {
  if (error.status === 401 || error.status === 403) return "auth_error";
  if (error.status === 402 || error.status === 429) return "quota_error";
  return error.retryable ? "retryable_error" : "request_error";
}

function notifyAttempt(observer: UpstreamRequest["onAttempt"], attempt: UpstreamAttemptTelemetry): void {
  try {
    observer?.(attempt);
  } catch {
    // Observability must not alter provider failover.
  }
}
