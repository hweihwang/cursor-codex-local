import { MAX_REQUEST_BYTES, UPSTREAM_FIRST_EVENT_TIMEOUT_MS, UPSTREAM_IDLE_EVENT_TIMEOUT_MS } from "./constants.ts";
import { ConversationIdentityStore } from "./conversation-identity.ts";
import { ConversationStateStore, type ConversationScope } from "./conversation-state.ts";
import { AppError, errorResponse } from "./errors.ts";
import { Logger } from "./log.ts";
import { modelsResponse, type PublishedModel } from "./models.ts";
import { isInvalidReasoningFailure, stripInvalidReasoning } from "./protocol/reasoning.ts";
import { normalizeRequest } from "./protocol/request.ts";
import { ChatAccumulator, encodeDone, encodeSse } from "./protocol/response.ts";
import { parseSse } from "./protocol/sse.ts";
import { validBearer } from "./security/keychain.ts";
import type { AppConfig, JsonObject } from "./types.ts";
import type { UpstreamTransport } from "./upstream.ts";

const MAX_STREAM_RETRIES = 5;
const MAX_ATTESTATION_BYTES = 64 * 1024;

export interface ServerDependencies {
  config: AppConfig;
  proxyKey: string;
  installationId: string;
  instanceNonce: string;
  models: PublishedModel[];
  upstream: UpstreamTransport;
  logger: Logger;
  state?: ConversationStateStore;
}

export function createRequestHandler(deps: ServerDependencies): (request: Request) => Promise<Response> {
  const state = deps.state ?? new ConversationStateStore();
  const identities = new ConversationIdentityStore();
  return async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json(
        { status: "ok", instance_nonce: deps.instanceNonce },
        { headers: { ...securityHeaders(), "cache-control": "no-store" } },
      );
    }
    if (url.pathname !== "/v1/models" && url.pathname !== "/v1/chat/completions") {
      return Response.json({ error: { message: "not found", type: "invalid_request_error", code: null } }, { status: 404, headers: securityHeaders() });
    }
    if (!validBearer(request, deps.proxyKey)) {
      return Response.json(
        { error: { message: "invalid or missing proxy API key", type: "authentication_error", code: "invalid_api_key" } },
        { status: 401, headers: { ...securityHeaders(), "www-authenticate": "Bearer" } },
      );
    }
    if (request.method === "GET" && url.pathname === "/v1/models") {
      return Response.json(modelsResponse(deps.models), { headers: securityHeaders() });
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      return Response.json({ error: { message: "method not allowed", type: "invalid_request_error", code: null } }, { status: 405, headers: securityHeaders() });
    }
    try {
      const contentLength = Number(request.headers.get("content-length") ?? 0);
      if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
        throw new AppError("request body is too large", 413, "invalid_request_error");
      }
      const bytes = await readBodyLimited(request, MAX_REQUEST_BYTES);
      let raw: JsonObject;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be an object");
        raw = parsed as JsonObject;
      } catch (error) {
        throw new AppError(`invalid JSON body: ${(error as Error).message}`, 400, "invalid_request_error");
      }
      const transportIdentity = requestConversationIdentity(request.headers);
      const fallbackIdentity = transportIdentity || requestBodyHasIdentity(raw)
        ? null
        : identities.resolve(raw, typeof raw.model === "string" ? raw.model : deps.config.defaultModel);
      const normalized = normalizeRequest(raw, {
        installationId: deps.installationId,
        defaultModel: deps.config.defaultModel,
        defaultReasoningEffort: deps.config.defaultReasoningEffort,
        models: deps.models,
        conversationIdentity: transportIdentity ?? fallbackIdentity,
      });
      const prepared = state.prepare(normalized.upstream, normalized.promptCacheKey, deps.installationId);
      deps.logger.requestShape(prepared.body);
      const startedAt = performance.now();
      const abort = new AbortController();
      const onAbort = () => abort.abort(request.signal.reason);
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) onAbort();
      let turnState = prepared.turnState;
      let upstreamBody = prepared.body;
      const startUpstream = async (): Promise<Response> => {
        const upstream = await deps.upstream.start({
          body: upstreamBody,
          promptCacheKey: normalized.promptCacheKey,
          installationId: deps.installationId,
          turnState,
          useResponsesLite: normalized.sendResponsesLiteHeader,
          signal: abort.signal,
          attestation: requestAttestation(request.headers),
          onTurnState: (value) => {
            turnState ??= value;
            state.captureTurnState(prepared.scope, value);
          },
          onInvalidReasoning: (repairedBody) => {
            upstreamBody = repairedBody;
            turnState = null;
            state.clear(prepared.scope);
          },
          onDiagnostics: (diagnostics) => deps.logger.upstreamShape(diagnostics),
        });
        const responseTurnState = upstream.headers.get("x-codex-turn-state");
        if (responseTurnState) {
          turnState ??= responseTurnState;
          state.captureTurnState(prepared.scope, responseTurnState);
        }
        if (!upstream.body) throw new AppError("Codex returned an empty stream", 502, "upstream_protocol_error", null, null, true);
        return upstream;
      };
      const retryUpstream = async (error: unknown, attempt: number): Promise<Response | null> => {
        if (abort.signal.aborted) return null;
        let repaired = false;
        const invalidReasoning = isInvalidReasoningFailure(error);
        if (invalidReasoning) {
          const repairedBody = stripInvalidReasoning(upstreamBody);
          if (repairedBody) {
            upstreamBody = repairedBody;
            turnState = null;
            state.clear(prepared.scope);
            repaired = true;
          }
        }
        if (invalidReasoning && !repaired) return null;
        if (!repaired && !retryableStreamError(error, abort.signal)) return null;
        if (!repaired) await waitBeforeStreamRetry(error, attempt, abort.signal);
        return startUpstream();
      };
      let upstream: Response;
      try {
        upstream = await startUpstream();
      } catch (error) {
        request.signal.removeEventListener("abort", onAbort);
        throw error;
      }
      if (!normalized.wantsStream) {
        try {
          return await nonStreamingResponse(
            upstream,
            retryUpstream,
            normalized.publicModel,
            normalized.reverseToolNames,
            abort,
            prepared.scope,
            state,
            deps.logger,
            startedAt,
          );
        } finally {
          request.signal.removeEventListener("abort", onAbort);
        }
      }
      return streamingResponse(upstream, retryUpstream, normalized.publicModel, normalized.reverseToolNames, normalized.wantsUsage, abort, prepared.scope, state, deps.logger, startedAt, () => {
        request.signal.removeEventListener("abort", onAbort);
      });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export function startServer(deps: ServerDependencies): ReturnType<typeof Bun.serve> {
  const handler = createRequestHandler(deps);
  return Bun.serve({
    hostname: deps.config.host,
    port: deps.config.port,
    idleTimeout: 255,
    maxRequestBodySize: MAX_REQUEST_BYTES,
    fetch: handler,
    error(error) {
      deps.logger.error(`server error: ${error.message}`);
      return errorResponse(error);
    },
  });
}

async function nonStreamingResponse(
  initialUpstream: Response,
  retryUpstream: (error: unknown, attempt: number) => Promise<Response | null>,
  publicModel: string,
  reverseToolNames: Map<string, string>,
  abort: AbortController,
  scope: ConversationScope,
  state: ConversationStateStore,
  logger: Logger,
  startedAt: number,
): Promise<Response> {
  let upstream = initialUpstream;
  for (let attempt = 0; ; attempt += 1) {
    const mapper = new ChatAccumulator({ publicModel, reverseToolNames });
    try {
      for await (const event of parseSse(upstream.body!, {
        firstEventTimeoutMs: UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
        idleEventTimeoutMs: UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
        signal: abort.signal,
      })) mapper.consume(event);
      mapper.assertTerminal();
      const items = mapper.responseItems();
      state.record(scope, items);
      logger.responseShape(items, mapper.usageDetails(), performance.now() - startedAt);
      return Response.json(mapper.toCompletion(), { headers: securityHeaders() });
    } catch (error) {
      if (attempt >= MAX_STREAM_RETRIES) throw error;
      const retry = await retryUpstream(error, attempt + 1);
      if (!retry) throw error;
      upstream = retry;
    }
  }
}

function streamingResponse(
  initialUpstream: Response,
  retryUpstream: (error: unknown, attempt: number) => Promise<Response | null>,
  publicModel: string,
  reverseToolNames: Map<string, string>,
  wantsUsage: boolean,
  abort: AbortController,
  scope: ConversationScope,
  state: ConversationStateStore,
  logger: Logger,
  startedAt: number,
  cleanup: () => void,
): Response {
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      keepalive = setInterval(() => controller.enqueue(new TextEncoder().encode(": keepalive\n\n")), 15_000);
      try {
        let upstream = initialUpstream;
        for (let attempt = 0; ; attempt += 1) {
          const mapper = new ChatAccumulator({ publicModel, reverseToolNames, wantsUsage });
          const buffered: JsonObject[] = [];
          let exposed = false;
          try {
            for await (const event of parseSse(upstream.body!, {
              firstEventTimeoutMs: UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
              idleEventTimeoutMs: UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
              signal: abort.signal,
            })) {
              const chunks = mapper.consume(event);
              if (!exposed && chunks.some(chatChunkIsMeaningful)) {
                for (const chunk of buffered) controller.enqueue(encodeSse(chunk));
                buffered.length = 0;
                exposed = true;
              }
              if (exposed) for (const chunk of chunks) controller.enqueue(encodeSse(chunk));
              else buffered.push(...chunks);
            }
            mapper.assertTerminal();
            for (const chunk of buffered) controller.enqueue(encodeSse(chunk));
            const items = mapper.responseItems();
            state.record(scope, items);
            logger.responseShape(items, mapper.usageDetails(), performance.now() - startedAt);
            controller.enqueue(encodeDone());
            break;
          } catch (error) {
            if (!exposed && attempt < MAX_STREAM_RETRIES) {
              const retry = await retryUpstream(error, attempt + 1);
              if (!retry) throw error;
              upstream = retry;
              continue;
            }
            throw error;
          }
        }
      } catch (error) {
        if (!cancelled) {
          const appError = error instanceof AppError ? error : new AppError(error instanceof Error ? error.message : String(error));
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

async function readBodyLimited(request: Request, limit: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel("request body too large").catch(() => {});
        throw new AppError("request body is too large", 413, "invalid_request_error");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function securityHeaders(): Record<string, string> {
  return {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
}

function requestConversationIdentity(headers: Headers): string | null {
  const explicit = firstSafeHeaderValue(
    headers.get("x-prompt-cache-key"),
    headers.get("x-cursor-conversation-id"),
    headers.get("x-cursor-thread-id"),
    headers.get("x-cursor-chat-id"),
    headers.get("x-codex-thread-id"),
    headers.get("thread-id"),
    headers.get("conversation-id"),
    headers.get("session-id"),
    headers.get("session_id"),
  );
  if (explicit) return explicit;
  const turnMetadata = headers.get("x-codex-turn-metadata");
  if (turnMetadata && turnMetadata.length <= 32 * 1024) {
    try {
      const metadata = JSON.parse(turnMetadata) as Record<string, unknown>;
      const identity = firstSafeHeaderValue(metadata.thread_id, metadata.conversation_id, metadata.session_id);
      if (identity) return identity;
    } catch {
      // Fall through to the weaker window identity.
    }
  }
  return firstSafeHeaderValue(headers.get("x-codex-window-id"));
}

function requestBodyHasIdentity(raw: JsonObject): boolean {
  if (hasNonEmptyString(raw.prompt_cache_key)) return true;
  const metadata = raw.client_metadata && typeof raw.client_metadata === "object" && !Array.isArray(raw.client_metadata)
    ? raw.client_metadata as JsonObject : null;
  if (!metadata) return false;
  if ([metadata.thread_id, metadata.conversation_id, metadata.session_id, metadata["x-codex-window-id"]].some(hasNonEmptyString)) return true;
  const turnMetadata = metadata["x-codex-turn-metadata"];
  if (typeof turnMetadata !== "string" || turnMetadata.length > 32 * 1024) return false;
  try {
    const parsed = JSON.parse(turnMetadata) as JsonObject;
    return [parsed.thread_id, parsed.conversation_id, parsed.session_id].some(hasNonEmptyString);
  } catch {
    return false;
  }
}

function requestAttestation(headers: Headers): string | null {
  const value = headers.get("x-oai-attestation");
  return value && Buffer.byteLength(value) <= MAX_ATTESTATION_BYTES ? value : null;
}

function firstSafeHeaderValue(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0 && value.length <= 256 && /^[\x20-\x7e]+$/.test(value)) return value;
  }
  return null;
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function chatChunkIsMeaningful(chunk: JsonObject): boolean {
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  return choices.some((value) => {
    const choice = value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
    const delta = choice?.delta && typeof choice.delta === "object" && !Array.isArray(choice.delta) ? choice.delta as JsonObject : null;
    return choice?.finish_reason !== null && choice?.finish_reason !== undefined
      || typeof delta?.content === "string" && delta.content.length > 0
      || typeof delta?.refusal === "string" && delta.refusal.length > 0
      || typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0
      || Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0
      || Array.isArray(delta?.response_items) && delta.response_items.length > 0;
  });
}

function retryableStreamError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  if (error instanceof AppError) return error.retryable;
  return !(error instanceof DOMException && error.name === "AbortError");
}

function waitBeforeStreamRetry(error: unknown, attempt: number, signal: AbortSignal): Promise<void> {
  const milliseconds = streamRetryDelayMs(error, attempt);
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    function done(): void {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function streamRetryDelayMs(error: unknown, attempt: number): number {
  if (error instanceof AppError && error.retryAfterMs !== null) {
    return Math.min(Math.max(0, error.retryAfterMs), 60_000);
  }
  return Math.min(250 * (2 ** Math.max(0, attempt - 1)), 4_000);
}
