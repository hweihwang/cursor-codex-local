export type JsonObject = Record<string, unknown>;

export type ReasoningEffort = string;

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
}

export interface AppConfig {
  host: "127.0.0.1";
  port: number;
  tunnel: boolean;
  tunnelId?: string | null;
  tunnelUrl?: string | null;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort | null;
  nativeWebSearch: boolean;
  verbose: boolean;
  deprecatedBehaviorFlags?: string[];
}

export interface RateLimitWindow {
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: number | null;
}

export interface RateLimitSnapshot {
  limitName: string | null;
  primary: RateLimitWindow;
  observedAt: number;
  providerId?: string;
  providerType?: "codex_subscription" | "openai_responses" | "openai_chat_completions";
}

export type HttpFallbackReason = "websocket_disabled" | "incompatible_request" | "websocket_unavailable";
export type WebSocketContinuation =
  | "reused"
  | "no_previous_response"
  | "properties_changed"
  | "context_shorter"
  | "context_changed";

export interface ResponseOutputTelemetry {
  items: number;
  clientToolCalls: number;
  webSearchCalls: number;
  urlCitations: number;
  reasoningItems: number;
  encryptedReasoningItems: number;
  reasoningSummaries: number;
}

export type UpstreamAttemptOutcome = "succeeded" | "fallback" | "auth_error" | "quota_error" | "retryable_error" | "request_error" | "aborted";

export interface UpstreamAttemptTelemetry {
  attempt: number;
  transport: "http" | "websocket" | null;
  credentialPosition: number | null;
  startedMs: number;
  elapsedMs: number;
  status: number | null;
  outcome: UpstreamAttemptOutcome;
  retryAfterMs: number | null;
}

export interface ResponseTelemetry {
  observedAt: number;
  requestNumber?: number;
  runNumber?: number;
  branchNumber?: number;
  terminalOutcome?: "completed" | "client_aborted" | "request_error" | "upstream_error";
  status?: number | null;
  errorCode?: string | null;
  providerId?: string;
  providerType?: "codex_subscription" | "openai_responses" | "openai_chat_completions";
  model: string;
  upstreamModel: string;
  reasoningEffort: string | null;
  transport: "http" | "websocket" | null;
  httpFallbackReason: HttpFallbackReason | null;
  previousResponseReused: boolean;
  websocketContinuation: WebSocketContinuation | null;
  cacheMode: string | null;
  cacheFallback: boolean;
  responsesLiteHeader: boolean;
  turnStateReused: boolean;
  turnStateReceived: boolean;
  replayedReasoningItems: number;
  clientToolResults: number;
  nativeWebSearchAvailable: boolean;
  nativeWebSearchInjected: boolean;
  nativeWebSearchFallback: boolean;
  suppressedClientWebSearchTools: number;
  elapsedMs: number;
  firstOutputMs: number | null;
  requestBytes?: number;
  contextWindowTokens?: number | null;
  maxOutputTokens?: number | null;
  upstreamAttempts?: UpstreamAttemptTelemetry[];
  usage: Usage | null;
  output: ResponseOutputTelemetry;
}

export interface ProviderRuntimeSummary {
  id: string;
  name: string;
  type: "codex_subscription" | "openai_responses" | "openai_chat_completions";
  ready: boolean;
  reasonCode: string | null;
  reason: string | null;
  availableCredentials: number | null;
  totalCredentials: number | null;
  aliases: string[];
}

export interface RuntimeTelemetry {
  terminalRequests?: number;
  completedResponses: number;
  clientAbortedRequests?: number;
  requestErrorResponses?: number;
  upstreamErrorResponses?: number;
  websocketResponses: number;
  httpResponses: number;
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  clientToolCalls: number;
  clientToolResults: number;
  webSearchCalls: number;
  urlCitations: number;
  nativeWebSearchFallbacks: number;
  suppressedClientWebSearchTools: number;
  replayedReasoningItems: number;
  usageResponses?: number;
  cacheUsageResponses?: number;
  reasoningUsageResponses?: number;
  firstOutputResponses?: number;
  failedUpstreamAttempts?: number;
  requestBytes?: number;
  providerCostResponses?: number;
  providerCost?: number;
  lastResponse: ResponseTelemetry | null;
  recentResponses: ResponseTelemetry[];
}

export interface RuntimeState {
  schemaVersion: 1;
  buildId: string;
  pid: number;
  port: number;
  startedAt: number;
  lastSeenAt: number;
  status: "starting" | "ready" | "draining" | "error";
  tunnelUrl: string | null;
  customApiMode: boolean;
  lastError: string | null;
  rateLimit: RateLimitSnapshot | null;
  telemetry: RuntimeTelemetry;
  inFlightRequests?: number;
  defaultModel?: string | null;
  providers?: ProviderRuntimeSummary[];
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
  cost?: number;
}

export interface NormalizedRequest {
  upstream: JsonObject;
  wantsStream: boolean;
  wantsUsage: boolean;
  publicModel: string;
  upstreamModel: string;
  promptCacheKey: string;
  reverseToolNames: Map<string, string>;
  useResponsesLite: boolean;
  sendResponsesLiteHeader: boolean;
  nativeWebSearchAvailable: boolean;
  injectedWebSearch: boolean;
  suppressedClientWebSearchTools: number;
}
