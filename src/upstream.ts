import { APP_NAME, APP_VERSION, CODEX_RESPONSES_URL, UPSTREAM_HEADERS_TIMEOUT_MS } from "./constants.ts";
import { AppError } from "./errors.ts";
import type { CodexAuth } from "./auth/codex-auth.ts";
import type { JsonObject } from "./types.ts";

export interface UpstreamRequest {
  body: JsonObject;
  promptCacheKey: string;
  installationId: string;
  turnState?: string | null;
  useResponsesLite?: boolean;
  signal?: AbortSignal;
  onInvalidReasoning?: () => void;
}

export interface UpstreamTransport {
  start(request: UpstreamRequest): Promise<Response>;
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class CodexUpstream implements UpstreamTransport {
  private readonly implicitCacheControlsSupported = new Map<string, boolean>();

  constructor(
    private readonly auth: CodexAuth,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  async start(request: UpstreamRequest): Promise<Response> {
    const requestedBody = request.body;
    const cacheFallback = implicitCacheFallback(requestedBody);
    const cacheKey = cacheCapabilityKey(requestedBody);
    let body = cacheKey && this.implicitCacheControlsSupported.get(cacheKey) === false && cacheFallback ? cacheFallback : requestedBody;
    let usedCacheFallback = body !== requestedBody;
    let snapshot = await this.auth.freshSnapshot();
    let response = await this.dispatch({ ...request, body }, snapshot.accessToken, snapshot.accountId);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      snapshot = await this.auth.refreshAfterUnauthorized(snapshot.accessToken);
      response = await this.dispatch({ ...request, body }, snapshot.accessToken, snapshot.accountId);
    }
    if (response.ok) {
      if (cacheFallback && cacheKey) this.implicitCacheControlsSupported.set(cacheKey, !usedCacheFallback);
      return response;
    }

    let detail = await safeErrorDetail(response);
    if (response.status === 400 && isInvalidReasoningError(detail)) {
      const repaired = stripEncryptedReasoning(body);
      if (repaired) {
        request.onInvalidReasoning?.();
        response = await this.dispatch({ ...request, body: repaired }, snapshot.accessToken, snapshot.accountId);
        body = repaired;
        if (response.ok) {
          if (cacheFallback && cacheKey) this.implicitCacheControlsSupported.set(cacheKey, !usedCacheFallback);
          return response;
        }
        detail = await safeErrorDetail(response);
      }
    }
    if (response.status === 400 && cacheFallback && !usedCacheFallback) {
      response = await this.dispatch({ ...request, body: cacheFallback }, snapshot.accessToken, snapshot.accountId);
      body = cacheFallback;
      usedCacheFallback = true;
      if (response.ok) {
        if (cacheKey) this.implicitCacheControlsSupported.set(cacheKey, false);
        return response;
      }
      detail = await safeErrorDetail(response);
      if (response.status === 400 && isInvalidReasoningError(detail)) {
        const repaired = stripEncryptedReasoning(body);
        if (repaired) {
          request.onInvalidReasoning?.();
          response = await this.dispatch({ ...request, body: repaired }, snapshot.accessToken, snapshot.accountId);
          if (response.ok) {
            if (cacheKey) this.implicitCacheControlsSupported.set(cacheKey, false);
            return response;
          }
          detail = await safeErrorDetail(response);
        }
      }
    }
    throw upstreamError(response.status, detail, response.headers.get("x-request-id"));
  }

  private async dispatch(request: UpstreamRequest, accessToken: string, accountId: string): Promise<Response> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new AppError("Codex response-header timeout", 504, "timeout_error")), UPSTREAM_HEADERS_TIMEOUT_MS);
    const abort = () => timeout.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    try {
      const metadata = asObject(request.body.client_metadata);
      const turnMetadata = stringValue(metadata?.["x-codex-turn-metadata"]);
      const windowId = stringValue(metadata?.["x-codex-window-id"]);
      const sessionId = stringValue(metadata?.session_id) ?? request.promptCacheKey;
      const threadId = stringValue(metadata?.thread_id) ?? sessionId;
      const headers: Record<string, string> = {
        accept: "text/event-stream",
        authorization: `Bearer ${accessToken}`,
        "chatgpt-account-id": accountId,
        "content-type": "application/json",
        "openai-beta": "responses=experimental",
        originator: "codex_cli_rs",
        "session-id": sessionId,
        session_id: sessionId,
        "thread-id": threadId,
        "user-agent": `${APP_NAME}/${APP_VERSION}`,
        "x-codex-installation-id": request.installationId,
      };
      if (request.turnState) headers["x-codex-turn-state"] = request.turnState;
      if (request.useResponsesLite) headers["x-openai-internal-codex-responses-lite"] = "true";
      if (turnMetadata) headers["x-codex-turn-metadata"] = turnMetadata;
      if (windowId) headers["x-codex-window-id"] = windowId;
      return await this.fetchFn(CODEX_RESPONSES_URL, {
        method: "POST",
        headers,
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
}

function stripEncryptedReasoning(body: JsonObject): JsonObject | null {
  if (!Array.isArray(body.input)) return null;
  let changed = false;
  const input: unknown[] = [];
  for (const value of body.input) {
    const item = value as JsonObject;
    if (item?.type !== "reasoning" || (!("encrypted_content" in item) && !("id" in item))) {
      input.push(value);
      continue;
    }
    changed = true;
    const clone = { ...item };
    delete clone.encrypted_content;
    delete clone.id;
    if (Array.isArray(clone.summary) && clone.summary.length) input.push(clone);
  }
  return changed ? { ...body, input } : null;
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

function isInvalidReasoningError(detail: string): boolean {
  const lower = detail.toLowerCase();
  return lower.includes("thinking_signature_invalid")
    || lower.includes("invalid reasoning")
    || lower.includes("encrypted_content")
    || (lower.includes("item with id") && lower.includes("not found"))
    || lower.includes("items are not persisted when store is set to false");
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

function upstreamError(status: number, detail: string, requestId: string | null): AppError {
  const message = requestId ? `${detail} (request id ${requestId})` : detail;
  const type = status === 401 || status === 403 ? "authentication_error"
    : status === 429 ? "rate_limit_error"
      : status >= 500 ? "server_error" : "invalid_request_error";
  return new AppError(message, status, type);
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
