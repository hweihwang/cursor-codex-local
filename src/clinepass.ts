import { ApiCredentialPool, type ApiCredential } from "./api-credential-pool.ts";
import {
  CLINEPASS_BASE_URL,
  CLINEPASS_KEYCHAIN_SERVICE,
  UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
  UPSTREAM_HEADERS_TIMEOUT_MS,
  UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
} from "./constants.ts";
import { AppError, retryAfterMs, securityHeaders } from "./errors.ts";
import {
  ChatChunkMapper,
  mapChatCompletionResponse,
  toChatCompletionsRequest,
  type ChatConversionProfile,
  type ClinePassConversion,
} from "./clinepass-convert.ts";
import { encodeDone, encodeSse } from "./protocol/response.ts";
import { parseSse } from "./protocol/sse.ts";
import type { JsonObject, UpstreamAttemptOutcome, UpstreamAttemptTelemetry, Usage } from "./types.ts";

const MAX_UPSTREAM_ERROR_BYTES = 4 * 1024;
const MAX_UPSTREAM_ERROR_MESSAGE = 500;
const MAX_UPSTREAM_NONSTREAM_BYTES = 4 * 1024 * 1024;
const MAX_UPSTREAM_PREFLIGHT_BYTES = 4 * 1024 * 1024;
const MAX_POOL_KEYS = 8;
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1_000;
const LONG_CONTEXT_HEADERS_TIMEOUT_MS = 5 * 60 * 1_000;
const LONG_CONTEXT_REQUEST_BYTES = 256 * 1024;

export interface ClinePassModel {
  publicId: string;
  upstreamId: string;
  displayName: string;
  contextWindowTokens?: number | null;
  maxOutputTokens?: number | null;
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
  chatCompatibility?: ChatConversionProfile;
  providerName?: string;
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

/**
 * Conversation-sticky key pool. A stable identity always lands on the same key so
 * Moonshot's per-account prefix cache keeps working within a conversation; keys
 * are skipped while cooling down after quota errors or removed after auth errors.
 * Cooldowns are in-memory and reset with the proxy.
 */
export class ClinePassPool extends ApiCredentialPool {
  constructor(credentials: readonly string[] | readonly ApiCredential[]) {
    if (credentials.length === 0) throw new AppError("ClinePass pool requires at least one API key");
    super(credentials.map((credential, index) => typeof credential === "string"
      ? { id: String(index + 1), key: credential }
      : credential));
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
  private readonly chatCompatibility: ChatConversionProfile;
  readonly providerName: string;

  constructor(options: ClinePassClientOptions) {
    this.providerName = options.providerName?.trim() || "ClinePass";
    const pool = options.pool ?? (options.apiKey ? new ClinePassPool([options.apiKey]) : null);
    if (!pool) throw new AppError(`${this.providerName} client requires apiKey or pool`);
    this.pool = pool;
    const environmentBaseUrl = process.env.CLINEPASS_BASE_URL;
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? environmentBaseUrl ?? CLINEPASS_BASE_URL, this.providerName);
    if (
      options.baseUrl === undefined
      && environmentBaseUrl !== undefined
      && baseUrl !== normalizeBaseUrl(CLINEPASS_BASE_URL, this.providerName)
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
    this.chatCompatibility = options.chatCompatibility ?? "kimi_preserved_thinking";
  }

  get availableCredentials(): number {
    return this.pool.usableCount;
  }

  get totalCredentials(): number {
    return this.pool.size;
  }

  async chatCompletions(
    raw: JsonObject,
    model: ClinePassModel,
    signal: AbortSignal,
    identity: string | null = null,
    chatCompatibility: ChatConversionProfile = this.chatCompatibility,
    onAttempt?: (attempt: UpstreamAttemptTelemetry) => void,
  ): Promise<{ response: Response; conversion: ClinePassConversion }> {
    const conversion = toChatCompletionsRequest(raw, chatCompatibility);
    const body = conversion.body;
    body.model = model.upstreamId;
    const payload = JSON.stringify(body);
    const requestStartedAt = performance.now();
    // ceiling: long-context admission waits at most five minutes; upgrade when the provider exposes an asynchronous admission signal.
    const headersTimeoutMs = model.contextWindowTokens && model.contextWindowTokens > 200_000 && Buffer.byteLength(payload) > LONG_CONTEXT_REQUEST_BYTES
      ? Math.max(this.headersTimeoutMs, LONG_CONTEXT_HEADERS_TIMEOUT_MS)
      : this.headersTimeoutMs;
    const tried = new Set<number>();
    let lastError: AppError | null = null;
    while (tried.size < this.pool.size) {
      const entry = this.pool.acquire(identity, tried);
      if (!entry) break;
      tried.add(entry.index);
      const label = entry.label ?? entry.id;
      const attemptStartedAt = performance.now();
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
        }, signal, headersTimeoutMs, this.providerName);
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel(`${this.providerName} redirects are not allowed`).catch(() => {});
          throw new AppError(`${this.providerName} redirects are not allowed`, 502, "upstream_protocol_error");
        }
        if (!response.ok) throw await upstreamError(response, signal, this.firstEventTimeoutMs, this.providerName);
        response = body.stream === true
          ? await preflightSse(response, signal, this.firstEventTimeoutMs, this.idleEventTimeoutMs, {
            publicModel: model.publicId,
            reverseToolNames: conversion.reverseToolNames,
            customToolNames: conversion.customToolNames,
          }, this.providerName)
          : await validateJsonResponse(response, signal, this.firstEventTimeoutMs, this.providerName, chatCompatibility);
        if (tried.size > 1) notifyFailover(this.onFailover, `${this.providerName} credential ${label} is serving the request`);
        notifyAttempt(onAttempt, attemptRecord({
          attempt: tried.size,
          credentialPosition: entry.index + 1,
          requestStartedAt,
          attemptStartedAt,
          status: response.status,
          outcome: "succeeded",
          retryAfterMs: null,
        }));
        return { response, conversion };
      } catch (error) {
        if (signal.aborted) {
          notifyAttempt(onAttempt, attemptRecord({
            attempt: tried.size,
            credentialPosition: entry.index + 1,
            requestStartedAt,
            attemptStartedAt,
            status: null,
            outcome: "aborted",
            retryAfterMs: null,
          }));
          throw signal.reason ?? error;
        }
        const appError = error instanceof AppError ? error : connectionError(error, this.providerName);
        notifyAttempt(onAttempt, attemptRecord({
          attempt: tried.size,
          credentialPosition: entry.index + 1,
          requestStartedAt,
          attemptStartedAt,
          status: appError.status,
          outcome: attemptOutcome(appError),
          retryAfterMs: appError.retryAfterMs,
        }));
        lastError = appError;
        if (appError.status === 401 || appError.status === 403) {
          this.pool.markDead(entry.index);
          notifyFailover(this.onFailover, `${this.providerName} credential ${label} was rejected (${appError.status}) and removed from the pool`);
          continue;
        }
        if (appError.status === 402 || appError.status === 429) {
          this.pool.cooldown(entry.index, appError.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
          notifyFailover(this.onFailover, `${this.providerName} credential ${label} is quota-limited and cooling down`);
          continue;
        }
        if (appError.retryable) {
          notifyFailover(this.onFailover, `${this.providerName} credential ${label} failed with a retryable ${appError.status}; trying another credential`);
          continue;
        }
        throw appError;
      }
    }
    if (this.pool.hasAvailable(new Set())) {
      if (lastError) throw lastError;
      throw new AppError(`${this.providerName} request failed before selecting an API key`, 502, "upstream_connection_error", null, null, true);
    }
    const nextAt = this.pool.nextAvailableAt(new Set());
    throw new AppError(
      this.pool.size > 1
        ? `all ${this.pool.size} ${this.providerName} API keys are cooling down or rejected`
        : `the ${this.providerName} API key is cooling down`,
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
  chatCompatibility: ChatConversionProfile = "kimi_preserved_thinking",
  onComplete?: (result: {
    items: JsonObject[];
    usage: Usage | null;
    elapsedMs: number;
    firstOutputMs: number | null;
    upstreamAttempts: UpstreamAttemptTelemetry[];
  }) => void,
  onFailure?: (result: {
    error: unknown;
    elapsedMs: number;
    firstOutputMs: number | null;
    upstreamAttempts: UpstreamAttemptTelemetry[];
  }) => void,
): Promise<Response> {
  const startedAt = performance.now();
  const upstreamAttempts: UpstreamAttemptTelemetry[] = [];
  const abort = new AbortController();
  const onAbort = () => abort.abort(clientSignal.reason);
  clientSignal.addEventListener("abort", onAbort, { once: true });
  if (clientSignal.aborted) onAbort();
  try {
    const { response: upstream, conversion } = await client.chatCompletions(
      raw,
      model,
      abort.signal,
      identity,
      chatCompatibility,
      (attempt) => upstreamAttempts.push(attempt),
    );
    const firstOutputMs = performance.now() - startedAt;
    const mapperOptions = {
      publicModel: model.publicId,
      reverseToolNames: conversion.reverseToolNames,
      customToolNames: conversion.customToolNames,
    };
    if (raw.stream !== true) {
      const completion = await upstream.json() as JsonObject;
      if (!completion || typeof completion !== "object" || Array.isArray(completion)) {
        throw new AppError(`${client.providerName} returned an invalid completion`, 502, "upstream_protocol_error", null, null, true);
      }
      const mapped = mapChatCompletionResponse(completion, mapperOptions);
      onComplete?.({
        items: completionResponseItems(mapped),
        usage: chatUsage(mapped.usage),
        elapsedMs: performance.now() - startedAt,
        firstOutputMs,
        upstreamAttempts,
      });
      return Response.json(mapped, { headers: securityHeaders() });
    }
    if (!upstream.body) throw new AppError(`${client.providerName} returned an empty stream`, 502, "upstream_protocol_error", null, null, true);
    return streamingPassthrough(
      upstream.body,
      mapperOptions,
      abort,
      () => clientSignal.removeEventListener("abort", onAbort),
      onComplete ? (items, usage) => onComplete({
        items,
        usage,
        elapsedMs: performance.now() - startedAt,
        firstOutputMs,
        upstreamAttempts,
      }) : undefined,
      onFailure ? (error) => onFailure({
        error,
        elapsedMs: performance.now() - startedAt,
        firstOutputMs,
        upstreamAttempts,
      }) : undefined,
    );
  } catch (error) {
    clientSignal.removeEventListener("abort", onAbort);
    onFailure?.({
      error,
      elapsedMs: performance.now() - startedAt,
      firstOutputMs: null,
      upstreamAttempts,
    });
    throw error;
  }
}

function normalizeBaseUrl(value: string, providerName: string): string {
  let baseUrl: URL;
  try {
    baseUrl = new URL(value);
  } catch {
    throw new AppError(`${providerName} base URL must be a valid HTTPS URL`);
  }
  const loopback = baseUrl.hostname === "127.0.0.1" || baseUrl.hostname === "[::1]" || baseUrl.hostname === "localhost";
  if ((baseUrl.protocol !== "https:" && !(baseUrl.protocol === "http:" && loopback)) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
    throw new AppError(`${providerName} base URL must use HTTPS (or loopback HTTP) without credentials, query, or fragment`);
  }
  return baseUrl.origin + baseUrl.pathname.replace(/\/+$/, "");
}

async function fetchWithHeadersTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number,
  providerName: string,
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
      const error = new AppError(`${providerName} response-header timeout after ${timeoutMs}ms`, 504, "timeout_error", null, null, true);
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

async function validateJsonResponse(
  response: Response,
  signal: AbortSignal,
  timeoutMs: number,
  providerName: string,
  chatCompatibility: ChatConversionProfile,
): Promise<Response> {
  const bytes = await readBoundedBody(
    response.body,
    MAX_UPSTREAM_NONSTREAM_BYTES,
    timeoutMs,
    signal,
    "non-stream response",
    providerName,
  );
  let completion: unknown;
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    completion = unwrapKimiCompletion(parsed, chatCompatibility);
    validateChatCompletion(completion);
  } catch (error) {
    throw new AppError(
      `${providerName} returned invalid completion JSON: ${error instanceof Error ? error.message : String(error)}`,
      502,
      "upstream_protocol_error",
      null,
      null,
      true,
    );
  }
  const body = new TextEncoder().encode(JSON.stringify(completion));
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function unwrapKimiCompletion(value: unknown, chatCompatibility: ChatConversionProfile): unknown {
  if (chatCompatibility !== "kimi_preserved_thinking" || !value || typeof value !== "object" || Array.isArray(value)) return value;
  const envelope = value as JsonObject;
  return envelope.success === true && envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
    ? envelope.data
    : value;
}

function validateChatCompletion(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("completion is not an object");
  const choices = (value as JsonObject).choices;
  if (!Array.isArray(choices) || choices.length === 0) throw new Error("completion.choices must be a non-empty array");
  for (const [index, value] of choices.entries()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`completion.choices[${index}] must be an object`);
    }
    const message = (value as JsonObject).message;
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new Error(`completion.choices[${index}].message must be an object`);
    }
    const output = message as JsonObject;
    const hasOutput = typeof output.content === "string" && output.content.length > 0
      || typeof output.reasoning === "string" && output.reasoning.length > 0
      || typeof output.reasoning_content === "string" && output.reasoning_content.length > 0
      || typeof output.refusal === "string" && output.refusal.length > 0
      || Array.isArray(output.tool_calls) && output.tool_calls.some((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return false;
        const call = value as JsonObject;
        const fn = call.function;
        return typeof call.id === "string" && call.id.length > 0
          && fn !== null && typeof fn === "object" && !Array.isArray(fn)
          && typeof (fn as JsonObject).name === "string" && ((fn as JsonObject).name as string).length > 0
          && typeof (fn as JsonObject).arguments === "string";
      });
    if (!hasOutput) throw new Error(`completion.choices[${index}].message contains no output`);
  }
}

async function preflightSse(
  response: Response,
  signal: AbortSignal,
  firstEventTimeoutMs: number,
  idleEventTimeoutMs: number,
  mapperOptions: { publicModel: string; reverseToolNames: Map<string, string>; customToolNames: Set<string> },
  providerName: string,
): Promise<Response> {
  if (!response.body) {
    throw new AppError(`${providerName} returned an empty stream`, 502, "upstream_protocol_error", null, null, true);
  }
  const events = parseSse(response.body, { firstEventTimeoutMs, idleEventTimeoutMs, signal });
  const mapper = new ChatChunkMapper(mapperOptions);
  const pending: JsonObject[] = [];
  let pendingBytes = 0;
  try {
    while (true) {
      const next = await events.next();
      if (next.done) {
        throw new AppError(`${providerName} returned an empty stream before output`, 502, "upstream_protocol_error", null, null, true);
      }
      pending.push(next.value);
      pendingBytes += Buffer.byteLength(JSON.stringify(next.value));
      if (pendingBytes > MAX_UPSTREAM_PREFLIGHT_BYTES) {
        throw new AppError(
          `${providerName} stream produced more than ${MAX_UPSTREAM_PREFLIGHT_BYTES} bytes before output`,
          502,
          "upstream_protocol_error",
          null,
          null,
          true,
        );
      }
      const mapped = mapper.consume(next.value);
      if (mapped.some(chatChunkHasOutput)) break;
      if (mapped.some(chatChunkIsTerminal)) {
        throw new AppError(`${providerName} response contained no output`, 502, "upstream_protocol_error", "empty_response", null, true);
      }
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

function chatChunkIsTerminal(chunk: JsonObject): boolean {
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  return choices.some((value) => {
    const choice = value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
    return typeof choice?.finish_reason === "string" && choice.finish_reason.length > 0;
  });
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
  providerName: string,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + timeoutMs;
  let total = 0;
  let completed = false;
  try {
    while (true) {
      const { value, done } = await readBodyChunk(reader, deadline, timeoutMs, signal, providerName);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new AppError(`${providerName} ${label} exceeds ${maxBytes} bytes`, 502, "upstream_protocol_error", null, null, true);
      }
      chunks.push(value);
    }
    completed = true;
  } finally {
    if (!completed) await reader.cancel(`${providerName} ${label} reader stopped`).catch(() => {});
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
  providerName: string,
): Promise<{ done: boolean; value?: Uint8Array | undefined }> {
  if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new AppError(`${providerName} response body timeout after ${timeoutMs}ms`, 504, "timeout_error", null, null, true);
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

function connectionError(error: unknown, providerName: string): AppError {
  const detail = error instanceof Error ? error.message : String(error);
  return new AppError(`${providerName} connection failed: ${detail}`, 502, "upstream_connection_error", null, null, true);
}

function streamingPassthrough(
  upstreamBody: ReadableStream<Uint8Array>,
  mapperOptions: { publicModel: string; reverseToolNames: Map<string, string>; customToolNames: Set<string> },
  abort: AbortController,
  cleanup: () => void,
  onComplete?: (items: JsonObject[], usage: Usage | null) => void,
  onFailure?: (error: unknown) => void,
): Response {
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      keepalive = setInterval(() => controller.enqueue(new TextEncoder().encode(": keepalive\n\n")), 15_000);
      try {
        const mapper = new ChatChunkMapper(mapperOptions);
        let usage: Usage | null = null;
        for await (const event of parseSse(upstreamBody, {
          firstEventTimeoutMs: UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
          idleEventTimeoutMs: UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
          signal: abort.signal,
        })) {
          usage = chatUsage(event.usage) ?? usage;
          for (const chunk of mapper.consume(event)) controller.enqueue(encodeSse(chunk));
        }
        for (const chunk of mapper.finish()) controller.enqueue(encodeSse(chunk));
        onComplete?.(mapper.telemetryItems(), usage);
        controller.enqueue(encodeDone());
      } catch (error) {
        onFailure?.(error);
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
      const error = reason instanceof Error ? reason : new DOMException("Aborted", "AbortError");
      abort.abort(error);
      onFailure?.(error);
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

function completionResponseItems(completion: JsonObject): JsonObject[] {
  const choices = Array.isArray(completion.choices) ? completion.choices : [];
  return choices.flatMap((value) => {
    const choice = value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
    const message = choice?.message && typeof choice.message === "object" && !Array.isArray(choice.message)
      ? choice.message as JsonObject : null;
    return Array.isArray(message?.response_items)
      ? message.response_items.filter((item): item is JsonObject => !!item && typeof item === "object" && !Array.isArray(item))
      : [];
  });
}

function chatUsage(value: unknown): Usage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = value as JsonObject;
  const prompt = finiteCount(usage.prompt_tokens);
  const completion = finiteCount(usage.completion_tokens);
  if (prompt === null || completion === null) return null;
  const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object" && !Array.isArray(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details as JsonObject
    : null;
  const completionDetails = usage.completion_tokens_details && typeof usage.completion_tokens_details === "object" && !Array.isArray(usage.completion_tokens_details)
    ? usage.completion_tokens_details as JsonObject
    : null;
  const cachedTokens = finiteCount(promptDetails?.cached_tokens);
  const cacheWriteTokens = finiteCount(promptDetails?.cache_write_tokens) ?? finiteCount(usage.cache_creation_input_tokens);
  const reasoningTokens = finiteCount(completionDetails?.reasoning_tokens);
  const cost = finiteAmount(usage.cost);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: finiteCount(usage.total_tokens) ?? prompt + completion,
    ...(cachedTokens === null && cacheWriteTokens === null ? {} : {
      prompt_tokens_details: {
        ...(cachedTokens === null ? {} : { cached_tokens: cachedTokens }),
        ...(cacheWriteTokens === null ? {} : { cache_write_tokens: cacheWriteTokens }),
      },
    }),
    ...(reasoningTokens === null ? {} : { completion_tokens_details: { reasoning_tokens: reasoningTokens } }),
    ...(cost === null ? {} : { cost }),
  };
}

function finiteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function finiteAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function attemptRecord(options: {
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

function attemptOutcome(error: AppError): UpstreamAttemptOutcome {
  if (error.status === 401 || error.status === 403) return "auth_error";
  if (error.status === 402 || error.status === 429) return "quota_error";
  return error.retryable ? "retryable_error" : "request_error";
}

function notifyAttempt(observer: ((attempt: UpstreamAttemptTelemetry) => void) | undefined, attempt: UpstreamAttemptTelemetry): void {
  try {
    observer?.(attempt);
  } catch {
    // Observability must not alter provider failover.
  }
}

async function upstreamError(response: Response, signal: AbortSignal, timeoutMs: number, providerName: string): Promise<AppError> {
  let text = "";
  try {
    const bytes = await readBoundedBody(response.body, MAX_UPSTREAM_ERROR_BYTES, timeoutMs, signal, "error response", providerName);
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    // The HTTP status and Retry-After remain authoritative when its detail body is unusable.
  }
  let message = `${providerName} returned HTTP ${response.status}`;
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

function notifyFailover(observer: (message: string) => void, message: string): void {
  try {
    observer(message);
  } catch {
    // Observability must not alter provider failover.
  }
}
