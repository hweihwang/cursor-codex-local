import { arch, platform, release } from "node:os";
import { APP_NAME, APP_VERSION, CODEX_RESPONSES_URL, UPSTREAM_HEADERS_TIMEOUT_MS } from "./constants.ts";
import { AppError } from "./errors.ts";
import { isInvalidReasoningFailure, stripInvalidReasoning } from "./protocol/reasoning.ts";
import { currentRateLimitSnapshot, parseRateLimitHeaders, withRateLimitContext } from "./rate-limits.ts";
import { ResponsesWebSocketPool, type WebSocketFactory } from "./responses-websocket.ts";
import type { CodexAuth } from "./auth/codex-auth.ts";
import type { HttpFallbackReason, JsonObject, RateLimitSnapshot, WebSocketContinuation } from "./types.ts";

export interface UpstreamRequest {
  body: JsonObject;
  promptCacheKey: string;
  installationId: string;
  turnState?: string | null;
  sendResponsesLiteHeader?: boolean;
  signal?: AbortSignal;
  onInvalidReasoning?: (repairedBody: JsonObject) => void;
  onTurnState?: (value: string) => void;
  attestation?: string | null;
  onDiagnostics?: (diagnostics: UpstreamDiagnostics) => void;
  onRateLimits?: (snapshot: RateLimitSnapshot) => void;
}

export interface UpstreamDiagnostics {
  transport: "http" | "websocket";
  cacheMode: "implicit" | "explicit" | "retention-24h" | "retention-memory" | "key-only" | "off";
  cacheFallback: boolean;
  responsesLiteHeader: boolean;
  turnStateReused: boolean;
  previousResponseReused: boolean;
  websocketContinuation: WebSocketContinuation | null;
  httpFallbackReason: HttpFallbackReason | null;
}

export interface UpstreamTransport {
  start(request: UpstreamRequest): Promise<Response>;
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type SleepFn = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

export interface CodexUpstreamOptions {
  fetchFn?: FetchFn;
  maxRetries?: number;
  sleepFn?: SleepFn;
  webSocketFactory?: WebSocketFactory | null;
}

export class CodexUpstream implements UpstreamTransport {
  private readonly implicitCacheControlsSupported = new Map<string, boolean>();
  private readonly fetchFn: FetchFn;
  private readonly maxRetries: number;
  private readonly sleepFn: SleepFn;
  private readonly webSocketPool: ResponsesWebSocketPool | null;

  constructor(
    private readonly auth: CodexAuth,
    options: CodexUpstreamOptions | FetchFn = {},
  ) {
    if (typeof options === "function") {
      this.fetchFn = options;
      this.maxRetries = 5;
      this.sleepFn = sleepWithSignal;
      this.webSocketPool = null;
    } else {
      this.fetchFn = options.fetchFn ?? fetch;
      this.maxRetries = options.maxRetries ?? 5;
      this.sleepFn = options.sleepFn ?? sleepWithSignal;
      const webSocketFactory = options.webSocketFactory === undefined
        ? options.fetchFn === undefined ? nativeWebSocketFactory : null
        : options.webSocketFactory;
      this.webSocketPool = webSocketFactory
        ? new ResponsesWebSocketPool(websocketUrl(CODEX_RESPONSES_URL), webSocketFactory)
        : null;
    }
  }

  async start(request: UpstreamRequest): Promise<Response> {
    const originalOnRateLimits = request.onRateLimits;
    const scopedRequest: UpstreamRequest = {
      ...request,
      ...(originalOnRateLimits
        ? { onRateLimits: (snapshot: RateLimitSnapshot) => notifyObserver(originalOnRateLimits, snapshot) }
        : {}),
    };
    const requestedBody = request.body;
    let cacheFallback = implicitCacheFallback(requestedBody);
    const cacheKey = cacheCapabilityKey(requestedBody);
    let body = cacheKey && this.implicitCacheControlsSupported.get(cacheKey) === false && cacheFallback ? cacheFallback : requestedBody;
    let usedCacheFallback = body !== requestedBody;
    let snapshot = await this.auth.freshSnapshot();
    const websocket = await this.startWebSocket({ ...scopedRequest, body }, snapshot.accessToken, snapshot.accountId);
    if (websocket.response) {
      return this.success(request, websocket.response, websocket.body, usedCacheFallback || websocket.body !== body);
    }
    const httpFallbackReason = websocket.fallbackReason;
    let response = await this.dispatchWithRetries({ ...scopedRequest, body }, snapshot.accessToken, snapshot.accountId);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      snapshot = await this.auth.refreshAfterUnauthorized(snapshot.accessToken);
      response = await this.dispatchWithRetries({ ...scopedRequest, body }, snapshot.accessToken, snapshot.accountId);
    }
    if (response.ok) {
      if (cacheFallback && cacheKey) this.implicitCacheControlsSupported.set(cacheKey, !usedCacheFallback);
      return this.success(request, response, body, usedCacheFallback, httpFallbackReason);
    }

    let detail = await safeErrorDetail(response);
    if (response.status === 400 && isInvalidReasoningFailure(detail)) {
      const repaired = stripInvalidReasoning(body);
      if (repaired) {
        request.onInvalidReasoning?.(repaired);
        response = await this.dispatchWithRetries({ ...scopedRequest, body: repaired }, snapshot.accessToken, snapshot.accountId);
        body = repaired;
        cacheFallback = implicitCacheFallback(body);
        if (response.ok) {
          if (cacheFallback && cacheKey) this.implicitCacheControlsSupported.set(cacheKey, !usedCacheFallback);
          return this.success(request, response, body, usedCacheFallback, httpFallbackReason);
        }
        detail = await safeErrorDetail(response);
      }
    }
    if (response.status === 400 && cacheFallback && !usedCacheFallback) {
      response = await this.dispatchWithRetries({ ...scopedRequest, body: cacheFallback }, snapshot.accessToken, snapshot.accountId);
      body = cacheFallback;
      usedCacheFallback = true;
      if (response.ok) {
        if (cacheKey) this.implicitCacheControlsSupported.set(cacheKey, false);
        return this.success(request, response, body, usedCacheFallback, httpFallbackReason);
      }
      detail = await safeErrorDetail(response);
      if (response.status === 400 && isInvalidReasoningFailure(detail)) {
        const repaired = stripInvalidReasoning(body);
        if (repaired) {
          request.onInvalidReasoning?.(repaired);
          response = await this.dispatchWithRetries({ ...scopedRequest, body: repaired }, snapshot.accessToken, snapshot.accountId);
          if (response.ok) {
            if (cacheKey) this.implicitCacheControlsSupported.set(cacheKey, false);
            return this.success(request, response, repaired, usedCacheFallback, httpFallbackReason);
          }
          detail = await safeErrorDetail(response);
        }
      }
    }
    throw withRateLimitContext(
      upstreamError(response.status, detail, response.headers.get("x-request-id"), retryAfterMs(response.headers)),
      currentRateLimitSnapshot(parseRateLimitHeaders(response.headers)),
    );
  }

  close(): void {
    this.webSocketPool?.close();
  }

  private success(
    request: UpstreamRequest,
    response: Response,
    body: JsonObject,
    cacheFallback: boolean,
    httpFallbackReason: HttpFallbackReason | null = null,
  ): Response {
    if (request.onDiagnostics) {
      const transport = response.headers.get("x-codex-upstream-transport") === "websocket" ? "websocket" : "http";
      notifyObserver(request.onDiagnostics, {
        transport,
        cacheMode: promptCacheMode(body),
        cacheFallback,
        responsesLiteHeader: request.sendResponsesLiteHeader === true,
        turnStateReused: !!request.turnState,
        previousResponseReused: response.headers.get("x-codex-previous-response-reused") === "true",
        websocketContinuation: transport === "websocket"
          ? websocketContinuation(response.headers.get("x-codex-websocket-continuation"))
          : null,
        httpFallbackReason: transport === "http" ? httpFallbackReason : null,
      });
    }
    return response;
  }

  private async startWebSocket(
    request: UpstreamRequest,
    accessToken: string,
    accountId: string,
  ): Promise<
    | { response: Response; body: JsonObject; fallbackReason: null }
    | { response: null; body: JsonObject; fallbackReason: HttpFallbackReason }
  > {
    if (!this.webSocketPool) {
      return { response: null, body: request.body, fallbackReason: "websocket_disabled" };
    }
    const body = websocketCandidate(request.body);
    if (!body) return { response: null, body: request.body, fallbackReason: "incompatible_request" };
    const response = await this.webSocketPool.start({
      key: `${accountId}\0${String(request.body.model ?? "")}\0${request.promptCacheKey}`,
      body,
      headers: this.requestHeaders(request, accessToken, accountId, true),
      authKey: `${accountId}\0${accessToken}`,
      turnState: request.turnState,
      sendResponsesLiteHeader: request.sendResponsesLiteHeader,
      signal: request.signal,
      onTurnState: request.onTurnState,
      ...(request.onRateLimits ? { onRateLimits: request.onRateLimits } : {}),
    });
    return response
      ? { response, body, fallbackReason: null }
      : { response: null, body, fallbackReason: "websocket_unavailable" };
  }

  private async dispatchWithRetries(request: UpstreamRequest, accessToken: string, accountId: string): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.dispatch(request, accessToken, accountId);
      } catch (error) {
        if (attempt >= this.maxRetries || request.signal?.aborted || !isRetryableDispatchError(error)) throw error;
        await this.sleepFn(backoffMs(attempt + 1), request.signal);
        continue;
      }
      const rateLimits = parseRateLimitHeaders(response.headers);
      if (rateLimits && request.onRateLimits) notifyObserver(request.onRateLimits, rateLimits);
      if (!isRetryableStatus(response.status) || attempt >= this.maxRetries) return response;
      const delay = retryAfterMs(response.headers) ?? backoffMs(attempt + 1);
      await response.body?.cancel("retrying transient upstream response").catch(() => {});
      await this.sleepFn(delay, request.signal);
    }
  }

  private async dispatch(request: UpstreamRequest, accessToken: string, accountId: string): Promise<Response> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new AppError("Codex response-header timeout", 504, "timeout_error", null, null, true)), UPSTREAM_HEADERS_TIMEOUT_MS);
    const abort = () => timeout.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    try {
      return await this.fetchFn(CODEX_RESPONSES_URL, {
        method: "POST",
        headers: this.requestHeaders(request, accessToken, accountId, false),
        body: JSON.stringify(request.body),
        signal: timeout.signal,
      });
    } catch (error) {
      if (timeout.signal.reason instanceof AppError) throw timeout.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
    }
  }

  private requestHeaders(request: UpstreamRequest, accessToken: string, accountId: string, websocket: boolean): Record<string, string> {
    const metadata = asObject(request.body.client_metadata);
    const turnMetadata = stringValue(metadata?.["x-codex-turn-metadata"]);
    const windowId = stringValue(metadata?.["x-codex-window-id"]);
    const sessionId = stringValue(metadata?.session_id) ?? request.promptCacheKey;
    const threadId = stringValue(metadata?.thread_id) ?? sessionId;
    const headers: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      "chatgpt-account-id": accountId,
      originator: APP_NAME.replaceAll("-", "_"),
      "session-id": sessionId,
      session_id: sessionId,
      "thread-id": threadId,
      "user-agent": `${APP_NAME}/${APP_VERSION} (${platform()} ${release()}; ${arch()})`,
      "x-codex-installation-id": request.installationId,
    };
    if (websocket) {
      headers["openai-beta"] = "responses_websockets=2026-02-06";
      headers["x-client-request-id"] = threadId;
    } else {
      headers.accept = "text/event-stream";
      headers["content-type"] = "application/json";
      if (request.turnState) headers["x-codex-turn-state"] = request.turnState;
      if (request.sendResponsesLiteHeader) headers["x-openai-internal-codex-responses-lite"] = "true";
    }
    if (request.attestation) headers["x-oai-attestation"] = request.attestation;
    if (turnMetadata) headers["x-codex-turn-metadata"] = turnMetadata;
    if (windowId) headers["x-codex-window-id"] = windowId;
    return headers;
  }
}

function implicitCacheFallback(body: JsonObject): JsonObject | null {
  const options = asObject(body.prompt_cache_options);
  if (options && options.mode !== "explicit" && !hasPromptCacheBreakpoint(body.input)) {
    const clone = { ...body };
    delete clone.prompt_cache_options;
    return clone;
  }
  if (body.prompt_cache_retention === "in_memory") {
    const clone = { ...body };
    delete clone.prompt_cache_retention;
    return clone;
  }
  return null;
}

function cacheCapabilityKey(body: JsonObject): string | null {
  const kind = body.prompt_cache_options !== undefined ? "options"
    : body.prompt_cache_retention === "in_memory" ? "retention" : null;
  return kind ? `${String(body.model ?? "unknown")}:${kind}` : null;
}

function hasPromptCacheBreakpoint(input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  return input.some((value) => {
    const item = asObject(value);
    return Array.isArray(item?.content) && item.content.some((part) => asObject(part)?.prompt_cache_breakpoint !== undefined);
  });
}

function promptCacheMode(body: JsonObject): UpstreamDiagnostics["cacheMode"] {
  const options = asObject(body.prompt_cache_options);
  if (options) return options.mode === "explicit" ? "explicit" : "implicit";
  if (hasPromptCacheBreakpoint(body.input)) return "explicit";
  if (body.prompt_cache_retention === "24h") return "retention-24h";
  if (body.prompt_cache_retention === "in_memory") return "retention-memory";
  return stringValue(body.prompt_cache_key) ? "key-only" : "off";
}

async function safeErrorDetail(response: Response): Promise<string> {
  const text = (await response.text().catch(() => "")).slice(0, 64 * 1024).trim();
  if (!text) return `Codex returned HTTP ${response.status}`;
  try {
    const json = JSON.parse(text) as JsonObject;
    const error = json.error as JsonObject | undefined;
    const message = typeof error?.message === "string" ? error.message : `Codex returned HTTP ${response.status}`;
    return typeof error?.code === "string" ? `${error.code}: ${message}` : message;
  } catch {
    return `Codex returned HTTP ${response.status}`;
  }
}

function upstreamError(status: number, detail: string, requestId: string | null, retryAfter: number | null): AppError {
  const message = requestId ? `${detail} (request id ${requestId})` : detail;
  const type = status === 401 || status === 403 ? "authentication_error"
    : status === 429 ? "rate_limit_error"
      : status >= 500 ? "server_error" : "invalid_request_error";
  return new AppError(message, status, type, null, retryAfter, isRetryableStatus(status));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function isRetryableDispatchError(error: unknown): boolean {
  if (error instanceof AppError) return error.retryable || error.status >= 500;
  return !(error instanceof DOMException && error.name === "AbortError");
}

function retryAfterMs(headers: Headers): number | null {
  const millisecondsValue = headers.get("retry-after-ms");
  const milliseconds = millisecondsValue === null ? Number.NaN : Number(millisecondsValue);
  if (Number.isFinite(milliseconds) && milliseconds >= 0) return Math.min(milliseconds, 60_000);
  const value = headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, 60_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(Math.max(0, date - Date.now()), 60_000) : null;
}

function backoffMs(attempt: number): number {
  return Math.min(250 * (2 ** Math.max(0, attempt - 1)), 4_000);
}

function sleepWithSignal(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    function done(): void {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function websocketCandidate(body: JsonObject): JsonObject | null {
  if (body.stream !== true || (body.tool_choice !== undefined && typeof body.tool_choice !== "string")) return null;
  if (hasPromptCacheBreakpoint(body.input)) return null;
  if (body.prompt_cache_options === undefined && body.prompt_cache_retention === undefined) return body;
  const fallback = implicitCacheFallback(body);
  if (!fallback || fallback.prompt_cache_options !== undefined || fallback.prompt_cache_retention !== undefined) return null;
  return fallback;
}

function websocketUrl(httpUrl: string): string {
  const url = new URL(httpUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function websocketContinuation(value: string | null): WebSocketContinuation | null {
  return value === "reused"
    || value === "no_previous_response"
    || value === "properties_changed"
    || value === "context_shorter"
    || value === "context_changed"
    ? value
    : null;
}

function nativeWebSocketFactory(url: string, options: Bun.WebSocketOptions): WebSocket {
  const Constructor = WebSocket as unknown as new (target: string, init: Bun.WebSocketOptions) => WebSocket;
  return new Constructor(url, options);
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function notifyObserver<T>(observer: (value: T) => void, value: T): void {
  try {
    observer(value);
  } catch {
    // Observability must never change transport behavior.
  }
}
