import { createHash, type Hash } from "node:crypto";
import { AppError } from "./errors.ts";
import { parseRateLimitEvent, parseRateLimitHeaders } from "./rate-limits.ts";
import type { JsonObject, RateLimitSnapshot } from "./types.ts";

const SESSION_TTL_MS = 30 * 60 * 1_000;
const MAX_SESSION_AGE_MS = 55 * 60 * 1_000;
const FAILURE_COOLDOWN_MS = 60_000;
const MAX_SESSIONS = 64;
export const MAX_UPSTREAM_FRAME_BYTES = 1024 * 1024;
export const MAX_UPSTREAM_RESPONSE_BYTES = 64 * 1024 * 1024;

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?: () => void;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export type WebSocketFactory = (url: string, options: Bun.WebSocketOptions) => WebSocketLike;

export interface ResponsesWebSocketRequest {
  key: string;
  body: JsonObject;
  headers: Record<string, string>;
  authKey: string;
  turnState: string | null | undefined;
  sendResponsesLiteHeader: boolean | undefined;
  signal: AbortSignal | undefined;
  onTurnState: ((value: string) => void) | undefined;
  onRateLimits?: (snapshot: RateLimitSnapshot) => void;
}

interface LastResponse {
  id: string;
  contextLength: number;
  contextFingerprint: string;
  propertiesFingerprint: string;
}

interface SessionRequestState {
  contextHash: Hash;
  contextLength: number;
  outputItemKeys: Set<string>;
  propertiesFingerprint: string;
  responseBytes: number;
  responseId: string | null;
  terminal: boolean;
}

export class ResponsesWebSocketPool {
  private readonly sessions = new Map<string, ResponsesWebSocketSession>();
  private readonly disabledUntil = new Map<string, number>();
  private readonly connecting = new Set<string>();
  private readonly shutdown = new AbortController();

  constructor(
    private readonly url: string,
    private readonly factory: WebSocketFactory = nativeWebSocketFactory,
    private readonly now: () => number = Date.now,
  ) {}

  async start(request: ResponsesWebSocketRequest): Promise<Response | null> {
    if (this.shutdown.signal.aborted) return null;
    this.purge();
    if ((this.disabledUntil.get(request.key) ?? 0) > this.now()) return null;
    let session = this.sessions.get(request.key);
    if (session?.busy) return null;
    if (session && !session.canReuse(request.authKey)) {
      session.terminate(false);
      this.sessions.delete(request.key);
      session = undefined;
    }
    if (!session) {
      if (this.connecting.has(request.key)) return null;
      if (!this.reserveSessionSlot()) return null;
      this.connecting.add(request.key);
      try {
        session = await ResponsesWebSocketSession.connect(
          this.url,
          request.headers,
          request.authKey,
          this.factory,
          request.signal ? AbortSignal.any([request.signal, this.shutdown.signal]) : this.shutdown.signal,
          this.now,
          () => this.invalidate(request.key, session!),
        );
      } catch {
        if (!this.shutdown.signal.aborted) this.disabledUntil.set(request.key, this.now() + FAILURE_COOLDOWN_MS);
        return null;
      } finally {
        this.connecting.delete(request.key);
      }
      if (this.shutdown.signal.aborted) {
        session.terminate(false);
        return null;
      }
      this.sessions.set(request.key, session);
    }
    try {
      return session.start(request);
    } catch {
      session.terminate(true);
      if (this.sessions.get(request.key) === session) this.sessions.delete(request.key);
      return null;
    }
  }

  close(): void {
    if (this.shutdown.signal.aborted) return;
    this.shutdown.abort(new DOMException("Codex websocket pool closed", "AbortError"));
    for (const session of this.sessions.values()) session.terminate(false);
    this.sessions.clear();
    this.connecting.clear();
    this.disabledUntil.clear();
  }

  private invalidate(key: string, session: ResponsesWebSocketSession): void {
    if (this.sessions.get(key) === session) this.sessions.delete(key);
    this.disabledUntil.set(key, this.now() + FAILURE_COOLDOWN_MS);
  }

  private purge(): void {
    const now = this.now();
    for (const [key, until] of this.disabledUntil) if (until <= now) this.disabledUntil.delete(key);
    for (const [key, session] of this.sessions) {
      if (!session.busy && (now - session.createdAt >= MAX_SESSION_AGE_MS || now - session.lastUsedAt > SESSION_TTL_MS)) {
        session.terminate(false);
        this.sessions.delete(key);
      }
    }
    while (this.sessions.size + this.connecting.size > MAX_SESSIONS && this.evictOldestIdle()) {
      // Keep evicting until established and connecting sessions fit the shared cap.
    }
  }

  private reserveSessionSlot(): boolean {
    while (this.sessions.size + this.connecting.size >= MAX_SESSIONS) {
      if (!this.evictOldestIdle()) return false;
    }
    return true;
  }

  private evictOldestIdle(): boolean {
    const oldest = [...this.sessions.entries()]
      .filter(([, session]) => !session.busy)
      .sort((left, right) => left[1].lastUsedAt - right[1].lastUsedAt)[0];
    if (!oldest) return false;
    oldest[1].terminate(false);
    this.sessions.delete(oldest[0]);
    return true;
  }
}

class ResponsesWebSocketSession {
  busy = false;
  readonly createdAt: number;
  lastUsedAt: number;
  private lastResponse: LastResponse | null = null;
  private closed = false;

  private constructor(
    private readonly socket: WebSocketLike,
    private readonly authKey: string,
    private readonly now: () => number,
    private readonly invalidate: () => void,
  ) {
    this.createdAt = now();
    this.lastUsedAt = this.createdAt;
  }

  static async connect(
    url: string,
    headers: Record<string, string>,
    authKey: string,
    factory: WebSocketFactory,
    signal: AbortSignal | undefined,
    now: () => number,
    invalidate: () => void,
  ): Promise<ResponsesWebSocketSession> {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    const socket = factory(url, { headers, perMessageDeflate: false });
    await waitForOpen(socket, signal);
    return new ResponsesWebSocketSession(socket, authKey, now, invalidate);
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.readyState === 1;
  }

  canReuse(authKey: string): boolean {
    return this.isOpen && this.authKey === authKey;
  }

  start(request: ResponsesWebSocketRequest): Response {
    if (!this.canReuse(request.authKey) || this.busy) throw new AppError("Codex websocket is unavailable", 502, "upstream_error", null, null, true);
    this.busy = true;
    this.lastUsedAt = this.now();
    const propertiesFingerprint = requestPropertiesFingerprint(request.body);
    const websocketRequest = websocketBody(request, this.lastResponse, propertiesFingerprint, this.now());
    const body = websocketRequest.body;
    const contextHash = createHash("sha256");
    const input = objectArray(request.body.input);
    for (const item of input) appendContextItem(contextHash, item);
    const state: SessionRequestState = {
      contextHash,
      contextLength: input.length,
      outputItemKeys: new Set(),
      propertiesFingerprint,
      responseBytes: 0,
      responseId: null,
      terminal: false,
    };
    const encoder = new TextEncoder();
    let cleaned = false;
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;

    const cleanup = (reuse: boolean, failed = !reuse) => {
      if (cleaned) return;
      cleaned = true;
      request.signal?.removeEventListener("abort", onAbort);
      this.socket.removeEventListener("message", onMessage);
      this.socket.removeEventListener("close", onClose);
      this.socket.removeEventListener("error", onError);
      this.busy = false;
      this.lastUsedAt = this.now();
      if (reuse && state.responseId) {
        this.lastResponse = {
          id: state.responseId,
          contextLength: state.contextLength,
          contextFingerprint: state.contextHash.digest("hex"),
          propertiesFingerprint: state.propertiesFingerprint,
        };
      } else {
        this.lastResponse = null;
      }
      if (!reuse) this.terminate(failed);
    };
    const fail = (failure: string | AppError) => {
      if (cleaned) return;
      cleanup(false);
      controller?.error(failure instanceof AppError
        ? failure
        : new AppError(failure, 502, "upstream_error", null, null, true));
    };
    const finish = (reuse: boolean, failed = !reuse) => {
      if (cleaned) return;
      cleanup(reuse, failed);
      controller?.close();
    };
    const onAbort = () => fail("Codex websocket request aborted");
    const onClose = () => {
      if (!state.terminal) fail("Codex websocket closed before a terminal response event");
    };
    const onError = () => fail("Codex websocket transport error");
    const onMessage = (rawEvent: Event) => {
      if (cleaned) return;
      const data = (rawEvent as MessageEvent).data;
      if (typeof data !== "string") {
        fail("Codex websocket returned a non-text frame");
        return;
      }
      const frameBytes = Buffer.byteLength(data);
      if (frameBytes > MAX_UPSTREAM_FRAME_BYTES) {
        fail(new AppError(
          `Codex websocket frame exceeded ${MAX_UPSTREAM_FRAME_BYTES} bytes`,
          502,
          "upstream_protocol_error",
          "upstream_frame_too_large",
        ));
        return;
      }
      state.responseBytes += frameBytes;
      if (state.responseBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
        fail(new AppError(
          `Codex websocket response exceeded ${MAX_UPSTREAM_RESPONSE_BYTES} bytes`,
          502,
          "upstream_protocol_error",
          "upstream_response_too_large",
        ));
        return;
      }
      let event: JsonObject;
      try {
        const parsed = JSON.parse(data) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("event is not an object");
        event = parsed as JsonObject;
      } catch (error) {
        fail(`Codex websocket returned malformed JSON: ${(error as Error).message}`);
        return;
      }
      const turnState = websocketTurnState(event);
      if (turnState && request.onTurnState) notifyObserver(request.onTurnState, turnState);
      const rateLimits = parseRateLimitEvent(event, this.now()) ?? websocketRateLimits(event, this.now());
      if (rateLimits && request.onRateLimits) notifyObserver(request.onRateLimits, rateLimits);
      if (event.type === "response.output_item.done") {
        const item = asObject(event.item);
        if (item) appendResponseItem(state, item, event);
      }
      if (event.type === "response.completed") {
        const response = asObject(event.response);
        const output = Array.isArray(response?.output) ? response.output : [];
        for (let index = 0; index < output.length; index += 1) {
          const item = asObject(output[index]);
          if (item) appendResponseItem(state, item, { output_index: index });
        }
        state.responseId = stringValue(response?.id);
        state.terminal = true;
      } else if (event.type === "response.incomplete") {
        state.terminal = true;
      } else if (event.type === "response.failed" || event.type === "response.cancelled" || event.type === "error") {
        state.terminal = true;
      }
      controller?.enqueue(encoder.encode(`data: ${data}\n\n`));
      if (state.terminal) {
        if (event.type === "response.completed") finish(state.outputItemKeys.size > 0, false);
        else if (event.type === "response.incomplete") finish(false, false);
        else finish(false, true);
      }
    };

    const thisSocketAddListeners = () => {
      this.socket.addEventListener("message", onMessage);
      this.socket.addEventListener("close", onClose);
      this.socket.addEventListener("error", onError);
    };
    const thisSocketSend = () => this.socket.send(JSON.stringify(body));
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        request.signal?.addEventListener("abort", onAbort, { once: true });
        if (request.signal?.aborted) {
          onAbort();
          return;
        }
        thisSocketAddListeners();
        try {
          thisSocketSend();
        } catch (error) {
          fail(`Could not send Codex websocket request: ${(error as Error).message}`);
        }
      },
      cancel() {
        cleanup(false, true);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-codex-upstream-transport": "websocket",
        "x-codex-previous-response-reused": body.previous_response_id === undefined ? "false" : "true",
        "x-codex-websocket-continuation": websocketRequest.continuation,
      },
    });
  }

  terminate(failed = true): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.socket.terminate) this.socket.terminate();
      else this.socket.close(1000, "session closed");
    } catch {
      // The session is already unusable; still invalidate it below.
    } finally {
      if (failed) this.invalidate();
    }
  }
}

function websocketBody(
  request: ResponsesWebSocketRequest,
  previousResponse: LastResponse | null,
  propertiesFingerprint: string,
  now: number,
): {
  body: JsonObject;
  continuation: "reused" | "no_previous_response" | "properties_changed" | "context_shorter" | "context_changed";
} {
  const body = structuredClone(request.body);
  body.type = "response.create";
  const metadata = asObject(body.client_metadata) ? { ...asObject(body.client_metadata)! } : {};
  metadata["x-codex-ws-stream-request-start-ms"] = String(now);
  if (request.turnState) metadata["x-codex-turn-state"] = request.turnState;
  if (request.sendResponsesLiteHeader) metadata.ws_request_header_x_openai_internal_codex_responses_lite = "true";
  body.client_metadata = metadata;

  if (!previousResponse) return { body, continuation: "no_previous_response" };
  if (previousResponse.propertiesFingerprint !== propertiesFingerprint) {
    return { body, continuation: "properties_changed" };
  }
  const currentInput = objectArray(request.body.input);
  if (currentInput.length < previousResponse.contextLength) return { body, continuation: "context_shorter" };
  if (contextFingerprint(currentInput.slice(0, previousResponse.contextLength)) !== previousResponse.contextFingerprint) {
    return { body, continuation: "context_changed" };
  }
  body.previous_response_id = previousResponse.id;
  body.input = currentInput.slice(previousResponse.contextLength);
  return { body, continuation: "reused" };
}

function requestPropertiesFingerprint(value: JsonObject): string {
  const ignored = new Set(["input", "client_metadata", "stream_options"]);
  const comparable = Object.fromEntries(Object.entries(value).filter(([key]) => !ignored.has(key)));
  return createHash("sha256").update(JSON.stringify(comparable)).digest("hex");
}

function contextFingerprint(items: readonly JsonObject[]): string {
  const hash = createHash("sha256");
  for (const item of items) appendContextItem(hash, item);
  return hash.digest("hex");
}

function appendContextItem(hash: Hash, item: JsonObject): void {
  const serialized = JSON.stringify(canonicalContextItem(item));
  hash.update(String(Buffer.byteLength(serialized))).update(":").update(serialized);
}

function canonicalContextItem(item: JsonObject): JsonObject {
  const comparable = structuredClone(item);
  delete comparable.id;
  delete comparable.status;
  if (comparable.type !== "message" || comparable.role !== "assistant" || !Array.isArray(comparable.content)) {
    return comparable;
  }
  return {
    type: "message",
    role: "assistant",
    content: comparable.content.map((rawPart) => {
      const part = asObject(rawPart);
      const text = stringValue(part?.text) ?? stringValue(part?.refusal);
      return text === null ? structuredClone(rawPart) : { type: "output_text", text };
    }),
  };
}

function appendResponseItem(state: SessionRequestState, item: JsonObject, event: JsonObject): void {
  const key = stringValue(item.id)
    ? `id:${String(item.id)}`
    : stringValue(item.call_id)
      ? `${String(item.type)}:call:${String(item.call_id)}`
      : typeof event.output_index === "number"
        ? `${String(item.type)}:index:${event.output_index}`
        : `${String(item.type)}:${JSON.stringify(item)}`;
  if (state.outputItemKeys.has(key)) return;
  state.outputItemKeys.add(key);
  appendContextItem(state.contextHash, item);
  state.contextLength += 1;
}

function websocketTurnState(event: JsonObject): string | null {
  if (event.type !== "response.metadata" && event.type !== "codex.response.metadata") return null;
  const headers = asObject(event.headers);
  if (!headers) return null;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "x-codex-turn-state") return stringValue(Array.isArray(value) ? value[0] : value);
  }
  return null;
}

function websocketRateLimits(event: JsonObject, observedAt: number): RateLimitSnapshot | null {
  if (event.type !== "response.metadata" && event.type !== "codex.response.metadata") return null;
  const headers = asObject(event.headers);
  return headers ? parseRateLimitHeaders(headers, observedAt) : null;
}

function waitForOpen(socket: WebSocketLike, signal?: AbortSignal): Promise<void> {
  if (socket.readyState === 1) return Promise.resolve();
  if (signal?.aborted) {
    try {
      if (socket.terminate) socket.terminate();
      else socket.close(1000, "handshake aborted");
    } catch {
      // Preserve the abort reason.
    }
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  if (socket.readyState >= 2) return Promise.reject(new AppError("Codex websocket closed during handshake", 502, "upstream_error", null, null, true));
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new AppError("Codex websocket connection timeout", 504, "timeout_error", null, null, true)), 30_000);
    const onOpen = () => finish();
    const onError = () => finish(new AppError("Codex websocket handshake failed", 502, "upstream_error", null, null, true));
    const onClose = () => finish(new AppError("Codex websocket closed during handshake", 502, "upstream_error", null, null, true));
    const onAbort = () => finish(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    const finish = (error?: unknown) => {
      clearTimeout(timeout);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        try {
          if (socket.terminate) socket.terminate();
          else socket.close(1000, "handshake failed");
        } catch {
          // Preserve the handshake error.
        }
        reject(error);
      }
      else resolve();
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function nativeWebSocketFactory(url: string, options: Bun.WebSocketOptions): WebSocketLike {
  const Constructor = WebSocket as unknown as new (target: string, init: Bun.WebSocketOptions) => WebSocketLike;
  return new Constructor(url, options);
}

function objectArray(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(asObject).filter((item): item is JsonObject => !!item) : [];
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
    // Observability must never interrupt websocket event processing.
  }
}
