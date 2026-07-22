import { MAX_REQUEST_BYTES, UPSTREAM_FIRST_EVENT_TIMEOUT_MS, UPSTREAM_IDLE_EVENT_TIMEOUT_MS } from "./constants.ts";
import { ConversationStateStore, type ConversationScope } from "./conversation-state.ts";
import { AppError, errorResponse } from "./errors.ts";
import { Logger } from "./log.ts";
import { modelsResponse, type PublishedModel } from "./models.ts";
import { normalizeRequest } from "./protocol/request.ts";
import { ChatAccumulator, encodeDone, encodeSse } from "./protocol/response.ts";
import { parseSse } from "./protocol/sse.ts";
import { validBearer } from "./security/keychain.ts";
import type { AppConfig, JsonObject } from "./types.ts";
import type { UpstreamTransport } from "./upstream.ts";

export interface ServerDependencies {
  config: AppConfig;
  proxyKey: string;
  installationId: string;
  models: PublishedModel[];
  upstream: UpstreamTransport;
  logger: Logger;
  state?: ConversationStateStore;
}

export function createRequestHandler(deps: ServerDependencies): (request: Request) => Promise<Response> {
  const state = deps.state ?? new ConversationStateStore();
  return async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok" }, { headers: securityHeaders() });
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
      const normalized = normalizeRequest(raw, {
        installationId: deps.installationId,
        defaultModel: deps.config.defaultModel,
        defaultReasoningEffort: deps.config.defaultReasoningEffort,
        models: deps.models,
      });
      const prepared = state.prepare(normalized.upstream, normalized.promptCacheKey, deps.installationId);
      deps.logger.requestShape(prepared.body);
      const abort = new AbortController();
      const onAbort = () => abort.abort(request.signal.reason);
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) onAbort();
      let upstream: Response;
      try {
        upstream = await deps.upstream.start({
          body: prepared.body,
          promptCacheKey: normalized.promptCacheKey,
          installationId: deps.installationId,
          turnState: prepared.turnState,
          useResponsesLite: normalized.useResponsesLite,
          signal: abort.signal,
          onInvalidReasoning: () => state.clear(prepared.scope),
        });
      } catch (error) {
        request.signal.removeEventListener("abort", onAbort);
        throw error;
      }
      state.captureTurnState(prepared.scope, upstream.headers.get("x-codex-turn-state"));
      if (!upstream.body) {
        request.signal.removeEventListener("abort", onAbort);
        throw new AppError("Codex returned an empty stream", 502, "upstream_protocol_error");
      }
      if (!normalized.wantsStream) {
        try {
          const mapper = new ChatAccumulator({ publicModel: normalized.publicModel, reverseToolNames: normalized.reverseToolNames });
          for await (const event of parseSse(upstream.body, {
            firstEventTimeoutMs: UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
            idleEventTimeoutMs: UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
            signal: abort.signal,
          })) mapper.consume(event);
          mapper.assertTerminal();
          state.record(prepared.scope, mapper.responseItems());
          return Response.json(mapper.toCompletion(), { headers: securityHeaders() });
        } finally {
          request.signal.removeEventListener("abort", onAbort);
        }
      }
      return streamingResponse(upstream.body, normalized.publicModel, normalized.reverseToolNames, normalized.wantsUsage, abort, prepared.scope, state, () => {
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

function streamingResponse(
  body: ReadableStream<Uint8Array>,
  publicModel: string,
  reverseToolNames: Map<string, string>,
  wantsUsage: boolean,
  abort: AbortController,
  scope: ConversationScope,
  state: ConversationStateStore,
  cleanup: () => void,
): Response {
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const mapper = new ChatAccumulator({ publicModel, reverseToolNames, wantsUsage });
      controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      keepalive = setInterval(() => controller.enqueue(new TextEncoder().encode(": keepalive\n\n")), 15_000);
      try {
        for await (const event of parseSse(body, {
          firstEventTimeoutMs: UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
          idleEventTimeoutMs: UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
          signal: abort.signal,
        })) {
          for (const chunk of mapper.consume(event)) controller.enqueue(encodeSse(chunk));
        }
        mapper.assertTerminal();
        state.record(scope, mapper.responseItems());
        controller.enqueue(encodeDone());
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
