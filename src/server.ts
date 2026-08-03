import { createHash } from "node:crypto";
import { clinePassChatCompletion } from "./clinepass.ts";
import { MAX_REQUEST_BYTES, UPSTREAM_FIRST_EVENT_TIMEOUT_MS, UPSTREAM_IDLE_EVENT_TIMEOUT_MS } from "./constants.ts";
import { ConversationIdentityStore } from "./conversation-identity.ts";
import { type ConversationStateStore, type ConversationScope } from "./conversation-state.ts";
import { AppError, errorResponse, securityHeaders } from "./errors.ts";
import { Logger } from "./log.ts";
import { chatModelForBinding, ProviderRegistry, type ResolvedProviderModel } from "./provider-registry.ts";
import { isInvalidReasoningFailure, stripInvalidReasoning } from "./protocol/reasoning.ts";
import { normalizeRequest } from "./protocol/request.ts";
import { ChatAccumulator, encodeDone, encodeSse } from "./protocol/response.ts";
import { parseSse } from "./protocol/sse.ts";
import { parseRateLimitEvent, withRateLimitContext } from "./rate-limits.ts";
import { MAX_UPSTREAM_FRAME_BYTES, MAX_UPSTREAM_RESPONSE_BYTES } from "./responses-websocket.ts";
import { validBearer } from "./security/keychain.ts";
import type { AppConfig, JsonObject, RateLimitSnapshot, ResponseTelemetry, UpstreamAttemptOutcome, UpstreamAttemptTelemetry, Usage } from "./types.ts";
import type { UpstreamDiagnostics } from "./upstream.ts";

const MAX_STREAM_RETRIES = 5;
const MAX_ATTESTATION_BYTES = 64 * 1024;
const MAX_TURN_METADATA_BYTES = 32 * 1024;
const MAX_INPUT_ITEMS = 2_048;
const MAX_MESSAGES = 2_048;
const MAX_TOOLS = 256;
const MAX_JSON_NESTING_DEPTH = 32;
const MAX_JSON_NODES = 100_000;
const MAX_RETAINED_HISTORY_ITEMS = 4_096;
const MAX_RETAINED_IDENTITY_BYTES = 4 * 1024;
const MAX_GLOBAL_IN_FLIGHT = 32;
const MAX_PER_KEY_IN_FLIGHT = 4;
const MAX_TELEMETRY_ATTEMPTS = 16;
const MAX_TELEMETRY_RUNS = 1_024;
const MAX_TELEMETRY_BRANCHES_PER_RUN = 64;
const MAX_TELEMETRY_BRANCH_HISTORY = 256;
const TELEMETRY_RUN_TTL_MS = 24 * 60 * 60 * 1_000;

export interface ServerDependencies {
  config: AppConfig;
  buildId: string;
  proxyKey: string;
  installationId: string;
  instanceNonce: string;
  logger: Logger;
  onRateLimits?: (snapshot: RateLimitSnapshot) => void;
  onResponse?: (snapshot: ResponseTelemetry) => void;
  registry: ProviderRegistry;
  onInFlightChange?: (count: number) => void;
}

interface ResponseObserver {
  resetFirstOutput(): void;
  chunks(chunks: readonly JsonObject[]): void;
  completed(items: readonly JsonObject[], usage: Usage | null, elapsedMs: number, urlCitations: number): void;
}

export function createRequestHandler(deps: ServerDependencies): (request: Request) => Promise<Response> {
  const identities = new ConversationIdentityStore();
  const admissions = new RequestAdmissions(deps.onInFlightChange);
  const telemetryRuns = new TelemetryRunTracker();
  return async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json(
        { status: "ok", instance_nonce: deps.instanceNonce, build_id: deps.buildId },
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
      return Response.json(deps.registry.modelsResponse(), { headers: securityHeaders() });
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      return Response.json({ error: { message: "method not allowed", type: "invalid_request_error", code: null } }, { status: 405, headers: securityHeaders() });
    }
    let releaseAdmission = () => {};
    let admissionTransferred = false;
    let requestRateLimits: RateLimitSnapshot | null = null;
    let resolved: ResolvedProviderModel | null = null;
    let recordTerminalFailure: ((error: unknown) => void) | null = null;
    const captureRateLimits = (snapshot: RateLimitSnapshot): void => {
      const attributed = resolved
        ? { ...snapshot, providerId: resolved.providerId, providerType: resolved.providerType }
        : snapshot;
      if (requestRateLimits && attributed.observedAt < requestRateLimits.observedAt) return;
      const changed = !requestRateLimits || !sameRateLimit(requestRateLimits, attributed);
      requestRateLimits = attributed;
      if (changed) deps.onRateLimits?.(attributed);
    };
    const captureRateLimitEvent = (event: JsonObject): void => {
      const snapshot = parseRateLimitEvent(event);
      if (snapshot) captureRateLimits(snapshot);
    };
    try {
      const releaseGlobal = admissions.acquireGlobal();
      releaseAdmission = releaseGlobal;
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
      validateRequestStructure(raw);
      const routed = deps.registry.resolve(raw.model);
      resolved = routed;
      if (routed.providerType === "openai_chat_completions") {
        const chatResolved = routed;
        const client = chatResolved.runtime.chatClient!;
        const identity = clinePassIdentity(request.headers, raw);
        const admissionIdentity = identity ?? identities.resolve(raw, `${chatResolved.providerId}:${chatResolved.alias}`);
        const telemetryRequest = telemetryRuns.request(chatResolved.providerId, admissionIdentity, raw);
        const chatStartedAt = performance.now();
        let terminalRecorded = false;
        let chatFirstOutputMs: number | null = null;
        let chatUpstreamAttempts: UpstreamAttemptTelemetry[] = [];
        const chatTelemetry = (options: {
          items: JsonObject[];
          usage: Usage | null;
          elapsedMs: number;
          firstOutputMs: number | null;
          upstreamAttempts: UpstreamAttemptTelemetry[];
          terminalOutcome?: ResponseTelemetry["terminalOutcome"];
          status?: number | null;
          errorCode?: string | null;
        }): void => {
          if (terminalRecorded) return;
          terminalRecorded = true;
          if (!deps.onResponse) return;
          try {
            deps.onResponse(responseTelemetry({
              publicModel: chatResolved.alias,
              upstreamModel: chatResolved.upstreamModel,
              providerId: chatResolved.providerId,
              providerType: chatResolved.providerType,
              ...telemetryRequest,
              reasoningEffort: null,
              diagnostics: CHAT_HTTP_DIAGNOSTICS,
              turnStateReceived: false,
              replayedReasoningItems: 0,
              clientToolResults: clientToolResultCount(raw),
              nativeWebSearchAvailable: false,
              nativeWebSearchInjected: false,
              nativeWebSearchFallback: false,
              suppressedClientWebSearchTools: 0,
              requestBytes: bytes.byteLength,
              contextWindowTokens: chatResolved.capabilities?.contextWindowTokens ?? null,
              maxOutputTokens: chatResolved.capabilities?.maxOutputTokens ?? null,
              urlCitations: 0,
              ...options,
            }));
          } catch {
            deps.logger.warn("response telemetry observer failed");
          }
        };
        recordTerminalFailure = (error) => {
          const attemptError = request.signal.aborted && !isAbortError(error)
            ? new DOMException("Aborted", "AbortError")
            : error;
          markLatestUpstreamAttemptFailed(chatUpstreamAttempts, attemptError, chatStartedAt);
          const failure = terminalFailure(error, chatUpstreamAttempts, request.signal.aborted);
          chatTelemetry({
            items: [],
            usage: null,
            elapsedMs: performance.now() - chatStartedAt,
            firstOutputMs: chatFirstOutputMs,
            upstreamAttempts: chatUpstreamAttempts,
            ...failure,
          });
        };
        const releaseKey = admissions.acquireKey(admissionKey(chatResolved.providerId, admissionIdentity));
        releaseAdmission = releaseTogether(releaseGlobal, releaseKey);
        const response = await clinePassChatCompletion(
          client,
          chatModelForBinding(chatResolved),
          raw,
          request.signal,
          identity,
          chatResolved.chatCompatibility ?? "standard",
          ({ items, usage, elapsedMs, firstOutputMs, upstreamAttempts }) => {
            chatFirstOutputMs = firstOutputMs;
            chatUpstreamAttempts = upstreamAttempts;
            chatTelemetry({ items, usage, elapsedMs, firstOutputMs, upstreamAttempts });
          },
          ({ error, firstOutputMs, upstreamAttempts }) => {
            chatFirstOutputMs = firstOutputMs;
            chatUpstreamAttempts = upstreamAttempts;
            recordTerminalFailure?.(error);
          },
        );
        const managed = releaseResponseOnCompletion(response, releaseAdmission);
        admissionTransferred = true;
        return managed;
      }
      const transportIdentity = requestConversationIdentity(request.headers);
      const routedModel = routed.alias;
      const fallbackIdentity = transportIdentity || requestBodyHasIdentity(raw)
        ? null
        : identities.resolve(raw, routedModel);
      const admissionIdentity = transportIdentity ?? requestBodyIdentity(raw) ?? fallbackIdentity!;
      const telemetryRequest = telemetryRuns.request(routed.providerId, admissionIdentity, raw);
      const startedAt = performance.now();
      let terminalRecorded = false;
      const emitResponseTelemetry = (snapshot: ResponseTelemetry): void => {
        if (terminalRecorded) return;
        terminalRecorded = true;
        try {
          deps.onResponse?.(snapshot);
        } catch {
          deps.logger.warn("response telemetry observer failed");
        }
      };
      recordTerminalFailure = (error) => {
        emitResponseTelemetry(responseTelemetry({
          publicModel: routed.alias,
          upstreamModel: routed.upstreamModel,
          providerId: routed.providerId,
          providerType: routed.providerType,
          ...telemetryRequest,
          reasoningEffort: routed.fixedReasoningEffort,
          diagnostics: null,
          turnStateReceived: false,
          replayedReasoningItems: 0,
          clientToolResults: clientToolResultCount(raw),
          nativeWebSearchAvailable: false,
          nativeWebSearchInjected: false,
          nativeWebSearchFallback: false,
          suppressedClientWebSearchTools: 0,
          elapsedMs: performance.now() - startedAt,
          firstOutputMs: null,
          requestBytes: bytes.byteLength,
          contextWindowTokens: routed.capabilities?.contextWindowTokens ?? null,
          maxOutputTokens: routed.capabilities?.maxOutputTokens ?? null,
          upstreamAttempts: [],
          items: [],
          urlCitations: 0,
          usage: null,
          ...terminalFailure(error, [], request.signal.aborted),
        }));
      };
      const releaseKey = admissions.acquireKey(admissionKey(
        routed.providerId,
        admissionIdentity,
      ));
      releaseAdmission = releaseTogether(releaseGlobal, releaseKey);
      const normalized = normalizeRequest(raw, {
        installationId: deps.installationId,
        defaultModel: routed.alias,
        defaultReasoningEffort: routed.fixedReasoningEffort,
        conversationIdentity: transportIdentity ?? fallbackIdentity,
        injectNativeWebSearch: routed.providerType === "codex_subscription"
          ? routed.runtime.config.type === "codex_subscription" && routed.runtime.config.experimental.nativeWebSearch
          : false,
        publicModel: routed.alias,
        upstreamModel: routed.upstreamModel,
        selectedModel: routed.codexModel,
        fixedReasoningEffort: routed.fixedReasoningEffort,
        priority: routed.priority,
        genericResponses: routed.providerType === "openai_responses",
      });
      const state = routed.runtime.state;
      const prepared = routed.providerType === "openai_responses"
        ? state.prepareReplay(normalized.upstream, normalized.promptCacheKey)
        : state.prepare(normalized.upstream, normalized.promptCacheKey, deps.installationId);
      deps.logger.requestShape(prepared.body);
      const replayedReasoningItems = encryptedReasoningCount(prepared.body.input)
        - encryptedReasoningCount(normalized.upstream.input);
      const clientToolResults = trailingClientToolOutputCount(prepared.body.input);
      let diagnostics: UpstreamDiagnostics | null = null;
      let firstOutputAt: number | null = null;
      let turnStateReceived = false;
      let nativeWebSearchFallbackUsed = false;
      const upstreamAttempts: UpstreamAttemptTelemetry[] = [];
      let upstreamAttemptNumber = 0;
      recordTerminalFailure = (error) => {
        const attemptError = request.signal.aborted && !isAbortError(error)
          ? new DOMException("Aborted", "AbortError")
          : error;
        markLatestUpstreamAttemptFailed(upstreamAttempts, attemptError, startedAt);
        emitResponseTelemetry(responseTelemetry({
          publicModel: normalized.publicModel,
          upstreamModel: normalized.upstreamModel,
          providerId: routed.providerId,
          providerType: routed.providerType,
          ...telemetryRequest,
          reasoningEffort: typeof (normalized.upstream.reasoning as JsonObject | undefined)?.effort === "string"
            ? (normalized.upstream.reasoning as JsonObject).effort as string
            : null,
          diagnostics,
          turnStateReceived,
          replayedReasoningItems: Math.max(0, replayedReasoningItems),
          clientToolResults,
          nativeWebSearchAvailable: normalized.nativeWebSearchAvailable,
          nativeWebSearchInjected: normalized.injectedWebSearch,
          nativeWebSearchFallback: nativeWebSearchFallbackUsed,
          suppressedClientWebSearchTools: normalized.suppressedClientWebSearchTools,
          elapsedMs: performance.now() - startedAt,
          firstOutputMs: firstOutputAt === null ? null : firstOutputAt - startedAt,
          requestBytes: bytes.byteLength,
          contextWindowTokens: routed.capabilities?.contextWindowTokens ?? null,
          maxOutputTokens: routed.capabilities?.maxOutputTokens ?? null,
          upstreamAttempts,
          items: [],
          urlCitations: 0,
          usage: null,
          ...terminalFailure(error, upstreamAttempts, request.signal.aborted || abort.signal.aborted),
        }));
      };
      const responseObserver: ResponseObserver = {
        resetFirstOutput() {
          firstOutputAt = null;
        },
        chunks(chunks) {
          if (firstOutputAt === null && chunks.some(chatChunkIsMeaningful)) firstOutputAt = performance.now();
        },
        completed(items, usage, elapsedMs, urlCitations) {
          emitResponseTelemetry(responseTelemetry({
              publicModel: normalized.publicModel,
              upstreamModel: normalized.upstreamModel,
              providerId: routed.providerId,
              providerType: routed.providerType,
              ...telemetryRequest,
              reasoningEffort: typeof (normalized.upstream.reasoning as JsonObject | undefined)?.effort === "string"
                ? (normalized.upstream.reasoning as JsonObject).effort as string
                : null,
              diagnostics,
              turnStateReceived,
              replayedReasoningItems: Math.max(0, replayedReasoningItems),
              clientToolResults,
              nativeWebSearchAvailable: normalized.nativeWebSearchAvailable,
              nativeWebSearchInjected: normalized.injectedWebSearch,
              nativeWebSearchFallback: nativeWebSearchFallbackUsed,
              suppressedClientWebSearchTools: normalized.suppressedClientWebSearchTools,
              elapsedMs,
              firstOutputMs: firstOutputAt === null ? null : firstOutputAt - startedAt,
              requestBytes: bytes.byteLength,
              contextWindowTokens: routed.capabilities?.contextWindowTokens ?? null,
              maxOutputTokens: routed.capabilities?.maxOutputTokens ?? null,
              upstreamAttempts,
              items,
              urlCitations,
              usage,
          }));
        },
      };
      const abort = new AbortController();
      const onAbort = () => abort.abort(request.signal.reason);
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) onAbort();
      let turnState = prepared.turnState;
      let upstreamBody = prepared.body;
      let sendResponsesLiteHeader = normalized.sendResponsesLiteHeader;
      const applyNativeWebSearchFallback = (error: unknown): boolean => {
        if (
          nativeWebSearchFallbackUsed
          || routed.providerType === "openai_responses"
          || !normalized.useResponsesLite
          || !normalized.injectedWebSearch
          || !isLiteNativeWebSearchRejection(error)
        ) return false;
        const fallback = withoutNativeWebSearch(upstreamBody);
        if (!fallback) return false;
        nativeWebSearchFallbackUsed = true;
        upstreamBody = fallback;
        sendResponsesLiteHeader = true;
        turnState = null;
        state.clearTurnState(prepared.scope);
        deps.logger.warn(`native web search omitted for one ${normalized.publicModel} retry after a Responses Lite incompatibility`);
        return true;
      };
      const startUpstream = async (): Promise<Response> => {
        const dispatchStartedAt = performance.now();
        const transport = routed.providerType === "openai_responses"
          ? routed.runtime.responsesUpstream!
          : routed.runtime.codexUpstream!;
        let upstream: Response;
        try {
          const codexProvider = routed.providerType === "codex_subscription";
          upstream = await transport.start({
            body: upstreamBody,
            promptCacheKey: normalized.promptCacheKey,
            ...(routed.providerType === "openai_responses" ? {
              credentialAffinityKey: transportIdentity ?? requestBodyIdentity(raw),
            } : {}),
            installationId: deps.installationId,
            signal: abort.signal,
            ...(codexProvider ? {
              turnState,
              sendResponsesLiteHeader,
              attestation: requestAttestation(request.headers),
              onTurnState: (value: string) => {
                turnStateReceived = true;
                turnState ??= value;
                state.captureTurnState(prepared.scope, value);
              },
            } : {}),
            onInvalidReasoning: (repairedBody) => {
              upstreamBody = repairedBody;
              turnState = null;
              state.clear(prepared.scope);
            },
            onDiagnostics: (value) => {
              diagnostics = value;
              deps.logger.upstreamShape(value);
            },
            onAttempt: (attempt) => {
              upstreamAttempts.push({
                ...attempt,
                attempt: ++upstreamAttemptNumber,
                startedMs: Math.max(0, Math.round(dispatchStartedAt - startedAt + attempt.startedMs)),
              });
              if (upstreamAttempts.length > MAX_TELEMETRY_ATTEMPTS) upstreamAttempts.shift();
            },
            onRateLimits: captureRateLimits,
          });
        } catch (error) {
          routed.runtime.observeFailure(error);
          throw error;
        }
        const responseTurnState = routed.providerType === "codex_subscription"
          ? upstream.headers.get("x-codex-turn-state")
          : null;
        if (responseTurnState) {
          turnStateReceived = true;
          turnState ??= responseTurnState;
          state.captureTurnState(prepared.scope, responseTurnState);
        }
        if (!upstream.body) throw new AppError(`${routed.providerName} returned an empty stream`, 502, "upstream_protocol_error", null, null, true);
        return upstream;
      };
      const retryUpstream = async (error: unknown, attempt: number): Promise<Response | null> => {
        if (abort.signal.aborted) return null;
        if (applyNativeWebSearchFallback(error)) {
          markLatestUpstreamAttemptFailed(upstreamAttempts, error, startedAt);
          return startUpstream();
        }
        if (error instanceof AppError && error.code === "empty_response") {
          if (attempt > 1) return null;
          turnState = null;
          state.clearTurnState(prepared.scope);
        }
        const invalidReasoning = isInvalidReasoningFailure(error);
        const repaired = applyInvalidReasoningRepair(error);
        if (invalidReasoning && !repaired) return null;
        if (!repaired && !retryableStreamError(error, abort.signal)) return null;
        if (!repaired) await waitBeforeStreamRetry(error, attempt, abort.signal);
        markLatestUpstreamAttemptFailed(upstreamAttempts, error, startedAt);
        return startUpstream();
      };
      const applyInvalidReasoningRepair = (error: unknown): boolean => {
        if (!isInvalidReasoningFailure(error)) return false;
        const repairedBody = stripInvalidReasoning(upstreamBody);
        if (!repairedBody) return false;
        upstreamBody = repairedBody;
        turnState = null;
        state.clear(prepared.scope);
        return true;
      };
      let upstream: Response;
      try {
        try {
          upstream = await startUpstream();
        } catch (error) {
          if (!applyNativeWebSearchFallback(error) && !applyInvalidReasoningRepair(error)) throw error;
          upstream = await startUpstream();
        }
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
            () => requestRateLimits,
            captureRateLimitEvent,
            responseObserver,
            (error) => routed.runtime.observeFailure(error),
          );
        } finally {
          request.signal.removeEventListener("abort", onAbort);
        }
      }
      const response = streamingResponse(
        upstream,
        retryUpstream,
        normalized.publicModel,
        normalized.reverseToolNames,
        normalized.wantsUsage,
        abort,
        prepared.scope,
        state,
        deps.logger,
        startedAt,
        () => requestRateLimits,
        captureRateLimitEvent,
        responseObserver,
        (error) => routed.runtime.observeFailure(error),
        (error) => recordTerminalFailure?.(error),
        () => {
          request.signal.removeEventListener("abort", onAbort);
          releaseAdmission();
        },
      );
      admissionTransferred = true;
      return response;
    } catch (error) {
      recordTerminalFailure?.(error);
      return errorResponse(withRateLimitContext(error, requestRateLimits));
    } finally {
      if (!admissionTransferred) releaseAdmission();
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
  rateLimits: () => RateLimitSnapshot | null,
  captureRateLimitEvent: (event: JsonObject) => void,
  observer: ResponseObserver,
  observeFailure: (error: unknown) => void,
): Promise<Response> {
  let upstream = initialUpstream;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) observer.resetFirstOutput();
    const mapper = new ChatAccumulator({ publicModel, reverseToolNames });
    try {
      for await (const event of parseSse(upstream.body!, {
        firstEventTimeoutMs: UPSTREAM_FIRST_EVENT_TIMEOUT_MS,
        idleEventTimeoutMs: UPSTREAM_IDLE_EVENT_TIMEOUT_MS,
        maxEventBytes: MAX_UPSTREAM_FRAME_BYTES,
        maxBufferBytes: MAX_UPSTREAM_RESPONSE_BYTES,
        signal: abort.signal,
      })) {
        captureRateLimitEvent(event);
        const chunks = mapper.consume(event);
        observer.chunks(chunks);
      }
      mapper.assertTerminal();
      const items = mapper.responseItems();
      state.record(scope, items);
      const usage = mapper.usageDetails();
      const elapsedMs = performance.now() - startedAt;
      logger.responseShape(items, usage, elapsedMs);
      observer.completed(items, usage, elapsedMs, mapper.urlCitationCount());
      return Response.json(mapper.toCompletion(), { headers: securityHeaders() });
    } catch (error) {
      observeFailure(error);
      if (attempt >= MAX_STREAM_RETRIES) throw withRateLimitContext(error, rateLimits());
      const retry = await retryUpstream(error, attempt + 1);
      if (!retry) throw withRateLimitContext(error, rateLimits());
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
  rateLimits: () => RateLimitSnapshot | null,
  captureRateLimitEvent: (event: JsonObject) => void,
  observer: ResponseObserver,
  observeFailure: (error: unknown) => void,
  terminalFailure: (error: unknown) => void,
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
              maxEventBytes: MAX_UPSTREAM_FRAME_BYTES,
              maxBufferBytes: MAX_UPSTREAM_RESPONSE_BYTES,
              signal: abort.signal,
            })) {
              captureRateLimitEvent(event);
              const chunks = mapper.consume(event);
              observer.chunks(chunks);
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
            const usage = mapper.usageDetails();
            const elapsedMs = performance.now() - startedAt;
            logger.responseShape(items, usage, elapsedMs);
            observer.completed(items, usage, elapsedMs, mapper.urlCitationCount());
            controller.enqueue(encodeDone());
            break;
          } catch (error) {
            observeFailure(error);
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
        terminalFailure(error);
        if (!cancelled) {
          const contextual = withRateLimitContext(error, rateLimits());
          const appError = contextual instanceof AppError
            ? contextual
            : new AppError(contextual instanceof Error ? contextual.message : String(contextual));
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
      terminalFailure(error);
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

class TelemetryRunTracker {
  private readonly runs = new Map<string, {
    runNumber: number;
    lastSeenAt: number;
    branches: Array<{ branchNumber: number; history: string[] }>;
    nextBranchNumber: number;
  }>();
  private requestNumber = 0;
  private nextRunNumber = 0;

  request(
    providerId: string,
    identity: string | null,
    raw: JsonObject,
  ): { requestNumber: number; runNumber: number; branchNumber: number } {
    this.requestNumber += 1;
    const now = Date.now();
    if (identity === null) return { requestNumber: this.requestNumber, runNumber: ++this.nextRunNumber, branchNumber: 1 };
    const key = `${providerId}\0${identity}`;
    const history = telemetryBranchHistory(raw);
    const existing = this.runs.get(key);
    if (existing && now - existing.lastSeenAt <= TELEMETRY_RUN_TTL_MS) {
      existing.lastSeenAt = now;
      let branch = bestTelemetryBranch(existing.branches, history);
      if (!branch) {
        const branchNumber = ++existing.nextBranchNumber;
        branch = { branchNumber, history };
        existing.branches.push(branch);
        if (existing.branches.length > MAX_TELEMETRY_BRANCHES_PER_RUN) existing.branches.shift();
      } else if (history.length >= branch.history.length) {
        branch.history = history;
      }
      return { requestNumber: this.requestNumber, runNumber: existing.runNumber, branchNumber: branch.branchNumber };
    }
    const runNumber = ++this.nextRunNumber;
    this.runs.set(key, {
      runNumber,
      lastSeenAt: now,
      branches: [{ branchNumber: 1, history }],
      nextBranchNumber: 1,
    });
    this.prune(now);
    return { requestNumber: this.requestNumber, runNumber, branchNumber: 1 };
  }

  private prune(now: number): void {
    for (const [key, run] of this.runs) {
      if (now - run.lastSeenAt > TELEMETRY_RUN_TTL_MS) this.runs.delete(key);
    }
    while (this.runs.size > MAX_TELEMETRY_RUNS) this.runs.delete(this.runs.keys().next().value!);
  }
}

function telemetryBranchHistory(raw: JsonObject): string[] {
  const source = Array.isArray(raw.messages) ? raw.messages : Array.isArray(raw.input) ? raw.input : [];
  // ceiling: compare the first 256 history items; upgrade when Cursor emits longer parallel branches without stable IDs.
  return source.slice(0, MAX_TELEMETRY_BRANCH_HISTORY).map((item) => createHash("sha256").update(JSON.stringify(item)).digest("hex"));
}

function bestTelemetryBranch(
  branches: ReadonlyArray<{ branchNumber: number; history: string[] }>,
  history: readonly string[],
): { branchNumber: number; history: string[] } | null {
  let best: { branchNumber: number; history: string[] } | null = null;
  let bestLength = -1;
  for (const branch of branches) {
    const common = commonPrefixLength(branch.history, history);
    if (common !== Math.min(branch.history.length, history.length) || common < bestLength) continue;
    best = branch;
    bestLength = common;
  }
  return best;
}

function commonPrefixLength(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length);
  let index = 0;
  while (index < length && left[index] === right[index]) index += 1;
  return index;
}

class RequestAdmissions {
  private global = 0;
  private readonly perKey = new Map<string, number>();

  constructor(private readonly onGlobalChange: ((count: number) => void) | undefined = undefined) {}

  acquireGlobal(): () => void {
    if (this.global >= MAX_GLOBAL_IN_FLIGHT) {
      throw new AppError(
        `too many in-flight requests; maximum is ${MAX_GLOBAL_IN_FLIGHT}`,
        429,
        "rate_limit_error",
        "global_in_flight_limit_exceeded",
        1_000,
      );
    }
    this.global += 1;
    this.notifyGlobalChange();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.global -= 1;
      this.notifyGlobalChange();
    };
  }

  acquireKey(key: string): () => void {
    const current = this.perKey.get(key) ?? 0;
    if (current >= MAX_PER_KEY_IN_FLIGHT) {
      throw new AppError(
        `too many in-flight requests for this conversation; maximum is ${MAX_PER_KEY_IN_FLIGHT}`,
        429,
        "rate_limit_error",
        "conversation_in_flight_limit_exceeded",
        1_000,
      );
    }
    this.perKey.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.perKey.get(key) ?? 1) - 1;
      if (remaining > 0) this.perKey.set(key, remaining);
      else this.perKey.delete(key);
    };
  }

  private notifyGlobalChange(): void {
    try {
      this.onGlobalChange?.(this.global);
    } catch {
      // Observability must not alter admissions.
    }
  }
}

function validateRequestStructure(raw: JsonObject): void {
  assertArrayLimit(raw.input, MAX_INPUT_ITEMS, "input", "input_limit_exceeded");
  assertArrayLimit(raw.messages, MAX_MESSAGES, "messages", "messages_limit_exceeded");
  assertArrayLimit(raw.tools, MAX_TOOLS, "tools", "tools_limit_exceeded");

  let nodes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: raw, depth: 1 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    nodes += 1;
    if (nodes > MAX_JSON_NODES) {
      throw new AppError(
        `request structure exceeds ${MAX_JSON_NODES} values`,
        400,
        "invalid_request_error",
        "request_structure_too_large",
      );
    }
    if (!value || typeof value !== "object") continue;
    if (depth > MAX_JSON_NESTING_DEPTH) {
      throw new AppError(
        `request nesting exceeds ${MAX_JSON_NESTING_DEPTH} levels`,
        400,
        "invalid_request_error",
        "request_nesting_too_deep",
      );
    }
    const children = Array.isArray(value) ? value : Object.values(value);
    if (nodes + stack.length + children.length > MAX_JSON_NODES) {
      throw new AppError(
        `request structure exceeds ${MAX_JSON_NODES} values`,
        400,
        "invalid_request_error",
        "request_structure_too_large",
      );
    }
    for (const child of children) stack.push({ value: child, depth: depth + 1 });
  }

  const history = Array.isArray(raw.messages) ? raw.messages : Array.isArray(raw.input) ? raw.input : [];
  let retainedItems = history.length;
  for (const value of history) {
    const item = value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
    retainedItems += Array.isArray(item?.tool_calls) ? item.tool_calls.length : 0;
    retainedItems += Array.isArray(item?.response_items) ? item.response_items.length : 0;
    if (retainedItems > MAX_RETAINED_HISTORY_ITEMS) {
      throw new AppError(
        `request history retains more than ${MAX_RETAINED_HISTORY_ITEMS} identity items`,
        400,
        "invalid_request_error",
        "request_history_limit_exceeded",
      );
    }
  }

  const metadata = raw.client_metadata && typeof raw.client_metadata === "object" && !Array.isArray(raw.client_metadata)
    ? raw.client_metadata as JsonObject : null;
  const turnMetadata = parseTurnMetadata(metadata?.["x-codex-turn-metadata"]);
  for (const value of [
    raw.prompt_cache_key,
    raw.user,
    metadata?.thread_id,
    metadata?.conversation_id,
    metadata?.session_id,
    metadata?.["x-codex-window-id"],
    turnMetadata?.thread_id,
    turnMetadata?.conversation_id,
    turnMetadata?.session_id,
  ]) {
    if (typeof value === "string" && Buffer.byteLength(value) > MAX_RETAINED_IDENTITY_BYTES) {
      throw new AppError(
        `conversation identity exceeds ${MAX_RETAINED_IDENTITY_BYTES} bytes`,
        400,
        "invalid_request_error",
        "conversation_identity_too_large",
      );
    }
  }
}

function assertArrayLimit(value: unknown, limit: number, field: string, code: string): void {
  if (Array.isArray(value) && value.length > limit) {
    throw new AppError(`${field} contains more than ${limit} items`, 400, "invalid_request_error", code);
  }
}

function requestBodyIdentity(raw: JsonObject): string | null {
  if (hasNonEmptyString(raw.prompt_cache_key)) return raw.prompt_cache_key as string;
  const metadata = raw.client_metadata && typeof raw.client_metadata === "object" && !Array.isArray(raw.client_metadata)
    ? raw.client_metadata as JsonObject : null;
  if (!metadata) return hasNonEmptyString(raw.user) ? raw.user as string : null;
  for (const value of [metadata.thread_id, metadata.conversation_id, metadata.session_id, metadata["x-codex-window-id"]]) {
    if (hasNonEmptyString(value)) return value as string;
  }
  const turnMetadata = metadata["x-codex-turn-metadata"];
  const parsed = parseTurnMetadata(turnMetadata);
  if (parsed) {
    for (const value of [parsed.thread_id, parsed.conversation_id, parsed.session_id]) {
      if (hasNonEmptyString(value)) return value as string;
    }
  }
  return hasNonEmptyString(raw.user) ? raw.user as string : null;
}

function admissionKey(providerId: string, identity: string): string {
  return createHash("sha256").update(providerId).update("\0").update(identity).digest("hex");
}

function releaseTogether(...releases: Array<() => void>): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const release of releases) release();
  };
}

function releaseResponseOnCompletion(response: Response, release: () => void): Response {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    reader.releaseLock();
    release();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(result.value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function clinePassIdentity(headers: Headers, raw: JsonObject): string | null {
  const transport = requestConversationIdentity(headers);
  if (transport) return transport;
  if (hasNonEmptyString(raw.prompt_cache_key)) return raw.prompt_cache_key as string;
  const metadata = raw.client_metadata && typeof raw.client_metadata === "object" && !Array.isArray(raw.client_metadata)
    ? raw.client_metadata as JsonObject : null;
  if (metadata) {
    const identity = firstSafeHeaderValue(metadata.thread_id, metadata.conversation_id, metadata.session_id);
    if (identity) return identity;
  }
  return firstSafeHeaderValue(raw.user);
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
  const turnMetadata = parseTurnMetadata(headers.get("x-codex-turn-metadata"));
  if (turnMetadata) {
    const identity = firstSafeHeaderValue(turnMetadata.thread_id, turnMetadata.conversation_id, turnMetadata.session_id);
    if (identity) return identity;
  }
  return firstSafeHeaderValue(headers.get("x-codex-window-id"));
}

function requestBodyHasIdentity(raw: JsonObject): boolean {
  if (hasNonEmptyString(raw.prompt_cache_key)) return true;
  const metadata = raw.client_metadata && typeof raw.client_metadata === "object" && !Array.isArray(raw.client_metadata)
    ? raw.client_metadata as JsonObject : null;
  if (!metadata) return hasNonEmptyString(raw.user);
  if ([metadata.thread_id, metadata.conversation_id, metadata.session_id, metadata["x-codex-window-id"]].some(hasNonEmptyString)) return true;
  const turnMetadata = parseTurnMetadata(metadata["x-codex-turn-metadata"]);
  return !!turnMetadata && [turnMetadata.thread_id, turnMetadata.conversation_id, turnMetadata.session_id].some(hasNonEmptyString)
    || hasNonEmptyString(raw.user);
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

function parseTurnMetadata(value: unknown): JsonObject | null {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_TURN_METADATA_BYTES) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : null;
  } catch {
    return null;
  }
}

function chatChunkIsMeaningful(chunk: JsonObject): boolean {
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  return choices.some((value) => {
    const choice = value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
    const delta = choice?.delta && typeof choice.delta === "object" && !Array.isArray(choice.delta) ? choice.delta as JsonObject : null;
    return typeof delta?.content === "string" && delta.content.length > 0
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

function isLiteNativeWebSearchRejection(error: unknown): boolean {
  if (!(error instanceof AppError) || error.status !== 400) return false;
  const detail = `${error.code ?? ""} ${error.message}`.toLowerCase();
  if (!/(unsupported|not supported|only supports|invalid|not allowed|cannot)/.test(detail)) return false;
  const mentionsWebSearch = detail.includes("web_search");
  const mentionsAdditionalTools = detail.includes("additional_tools");
  const mentionsLite = detail.includes("responses lite")
    || detail.includes("responses-lite")
    || detail.includes("x-openai-internal-codex-responses-lite")
    || detail.includes("x_openai_internal_codex_responses_lite");
  return mentionsWebSearch && (mentionsAdditionalTools || mentionsLite)
    || mentionsLite && detail.includes("only supports function tools");
}

function withoutNativeWebSearch(body: JsonObject): JsonObject | null {
  if (!Array.isArray(body.tools)) return null;
  const tools = body.tools.filter((value) => {
    return !(value && typeof value === "object" && !Array.isArray(value) && (value as JsonObject).type === "web_search");
  });
  if (tools.length === body.tools.length) return null;
  const fallback = structuredClone(body);
  if (tools.length > 0) fallback.tools = structuredClone(tools);
  else delete fallback.tools;
  return fallback;
}

function sameRateLimit(left: RateLimitSnapshot, right: RateLimitSnapshot): boolean {
  return left.limitName === right.limitName
    && left.primary.usedPercent === right.primary.usedPercent
    && left.primary.windowMinutes === right.primary.windowMinutes
    && left.primary.resetsAt === right.primary.resetsAt;
}

function encryptedReasoningCount(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  return value.filter((item) => {
    return item && typeof item === "object" && !Array.isArray(item)
      && (item as JsonObject).type === "reasoning"
      && typeof (item as JsonObject).encrypted_content === "string";
  }).length;
}

function trailingClientToolOutputCount(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  let count = 0;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    const item = value[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) break;
    const output = item as JsonObject;
    const isOutput = output.type === "function_call_output"
      || output.type === "custom_tool_call_output"
      || (output.type === "tool_search_output" && output.execution === "client");
    if (!isOutput) break;
    count += 1;
  }
  return count;
}

function clientToolResultCount(raw: JsonObject): number {
  if (Array.isArray(raw.input)) return trailingClientToolOutputCount(raw.input);
  if (!Array.isArray(raw.messages)) return 0;
  let count = 0;
  for (let index = raw.messages.length - 1; index >= 0; index -= 1) {
    const message = raw.messages[index];
    if (!message || typeof message !== "object" || Array.isArray(message) || (message as JsonObject).role !== "tool") break;
    count += 1;
  }
  return count;
}

function markLatestUpstreamAttemptFailed(
  attempts: UpstreamAttemptTelemetry[],
  error: unknown,
  requestStartedAt: number,
): void {
  let attempt: UpstreamAttemptTelemetry | undefined;
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    if (attempts[index]!.outcome === "succeeded") {
      attempt = attempts[index];
      break;
    }
  }
  if (!attempt) return;
  attempt.status = error instanceof AppError ? error.status : null;
  attempt.outcome = upstreamFailureOutcome(error);
  attempt.retryAfterMs = error instanceof AppError ? error.retryAfterMs : null;
  attempt.elapsedMs = Math.max(attempt.elapsedMs, Math.round(performance.now() - requestStartedAt - attempt.startedMs));
}

function upstreamFailureOutcome(error: unknown): UpstreamAttemptOutcome {
  if (isAbortError(error)) return "aborted";
  if (!(error instanceof AppError)) return "retryable_error";
  if (error.status === 401 || error.status === 403) return "auth_error";
  if (error.status === 402 || error.status === 429) return "quota_error";
  return error.retryable ? "retryable_error" : "request_error";
}

function terminalFailure(
  error: unknown,
  attempts: readonly UpstreamAttemptTelemetry[],
  aborted: boolean,
): Pick<ResponseTelemetry, "terminalOutcome" | "status" | "errorCode"> {
  if (aborted || isAbortError(error) || attempts.some((attempt) => attempt.outcome === "aborted")) {
    return { terminalOutcome: "client_aborted", status: null, errorCode: "client_aborted" };
  }
  const appError = error instanceof AppError ? error : null;
  const upstream = attempts.length > 0 || !!appError?.retryable || (appError?.status ?? 0) >= 500;
  const fallbackCode = upstream ? "upstream_error" : "request_error";
  const candidate = appError?.code ?? appError?.type ?? fallbackCode;
  const errorCode = /^[a-z][a-z0-9_-]{0,63}$/.test(candidate) ? candidate : fallbackCode;
  return {
    terminalOutcome: upstream ? "upstream_error" : "request_error",
    status: appError?.status ?? null,
    errorCode,
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function responseTelemetry(options: {
  publicModel: string;
  upstreamModel: string;
  providerId?: string;
  providerType?: "codex_subscription" | "openai_responses" | "openai_chat_completions";
  requestNumber: number;
  runNumber: number;
  branchNumber: number;
  terminalOutcome?: ResponseTelemetry["terminalOutcome"];
  status?: number | null;
  errorCode?: string | null;
  reasoningEffort: string | null;
  diagnostics: UpstreamDiagnostics | null;
  turnStateReceived: boolean;
  replayedReasoningItems: number;
  clientToolResults: number;
  nativeWebSearchAvailable: boolean;
  nativeWebSearchInjected: boolean;
  nativeWebSearchFallback: boolean;
  suppressedClientWebSearchTools: number;
  elapsedMs: number;
  firstOutputMs: number | null;
  requestBytes: number;
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
  upstreamAttempts: readonly UpstreamAttemptTelemetry[];
  items: readonly JsonObject[];
  urlCitations: number;
  usage: Usage | null;
}): ResponseTelemetry {
  const reasoning = options.items.filter((item) => item.type === "reasoning");
  return {
    observedAt: Date.now(),
    requestNumber: options.requestNumber,
    runNumber: options.runNumber,
    branchNumber: options.branchNumber,
    terminalOutcome: options.terminalOutcome ?? "completed",
    status: options.status === undefined ? 200 : options.status,
    errorCode: options.errorCode ?? null,
    ...(options.providerId ? { providerId: options.providerId } : {}),
    ...(options.providerType ? { providerType: options.providerType } : {}),
    model: /^[\x20-\x7e]{1,128}$/.test(options.publicModel) ? options.publicModel : "unknown",
    upstreamModel: /^[a-zA-Z0-9._/-]{1,128}$/.test(options.upstreamModel) ? options.upstreamModel : "unknown",
    reasoningEffort: options.reasoningEffort && /^[a-z][a-z0-9_-]{0,63}$/.test(options.reasoningEffort)
      ? options.reasoningEffort
      : null,
    transport: options.diagnostics?.transport ?? null,
    httpFallbackReason: options.diagnostics?.httpFallbackReason ?? null,
    previousResponseReused: options.diagnostics?.previousResponseReused ?? false,
    websocketContinuation: options.diagnostics?.websocketContinuation ?? null,
    cacheMode: options.diagnostics?.cacheMode ?? null,
    cacheFallback: options.diagnostics?.cacheFallback ?? false,
    responsesLiteHeader: options.diagnostics?.responsesLiteHeader ?? false,
    turnStateReused: options.diagnostics?.turnStateReused ?? false,
    turnStateReceived: options.turnStateReceived,
    replayedReasoningItems: options.replayedReasoningItems,
    clientToolResults: options.clientToolResults,
    nativeWebSearchAvailable: options.nativeWebSearchAvailable,
    nativeWebSearchInjected: options.nativeWebSearchInjected,
    nativeWebSearchFallback: options.nativeWebSearchFallback,
    suppressedClientWebSearchTools: options.suppressedClientWebSearchTools,
    elapsedMs: Math.max(0, Math.round(options.elapsedMs)),
    firstOutputMs: options.firstOutputMs === null ? null : Math.max(0, Math.round(options.firstOutputMs)),
    requestBytes: Math.max(0, Math.round(options.requestBytes)),
    contextWindowTokens: options.contextWindowTokens,
    maxOutputTokens: options.maxOutputTokens,
    upstreamAttempts: structuredClone(options.upstreamAttempts.slice(-MAX_TELEMETRY_ATTEMPTS)),
    usage: options.usage ? structuredClone(options.usage) : null,
    output: {
      items: options.items.length,
      clientToolCalls: options.items.filter(isClientToolCall).length,
      webSearchCalls: options.items.filter((item) => item.type === "web_search_call").length,
      urlCitations: options.urlCitations,
      reasoningItems: reasoning.length,
      encryptedReasoningItems: reasoning.filter((item) => typeof item.encrypted_content === "string").length,
      reasoningSummaries: reasoning.filter((item) => Array.isArray(item.summary) && item.summary.length > 0).length,
    },
  };
}

function isClientToolCall(item: JsonObject): boolean {
  return item.type === "function_call"
    || item.type === "custom_tool_call"
    || (item.type === "tool_search_call" && item.execution === "client");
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

const CHAT_HTTP_DIAGNOSTICS: UpstreamDiagnostics = {
  transport: "http",
  cacheMode: "off",
  cacheFallback: false,
  responsesLiteHeader: false,
  turnStateReused: false,
  previousResponseReused: false,
  websocketContinuation: null,
  httpFallbackReason: null,
};
