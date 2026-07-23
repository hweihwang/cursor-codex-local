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
}

export interface ResponseOutputTelemetry {
  items: number;
  clientToolCalls: number;
  webSearchCalls: number;
  reasoningItems: number;
  encryptedReasoningItems: number;
  reasoningSummaries: number;
}

export interface ResponseTelemetry {
  observedAt: number;
  model: string;
  transport: "http" | "websocket" | null;
  cacheMode: string | null;
  cacheFallback: boolean;
  responsesLiteHeader: boolean;
  turnStateReused: boolean;
  turnStateReceived: boolean;
  replayedReasoningItems: number;
  clientToolResults: number;
  elapsedMs: number;
  firstOutputMs: number | null;
  usage: Usage | null;
  output: ResponseOutputTelemetry;
}

export interface RuntimeTelemetry {
  completedResponses: number;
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
  replayedReasoningItems: number;
  lastResponse: ResponseTelemetry | null;
}

export interface RuntimeState {
  schemaVersion: 1;
  buildId: string;
  pid: number;
  port: number;
  startedAt: number;
  lastSeenAt: number;
  status: "starting" | "ready" | "error";
  tunnelUrl: string | null;
  customApiMode: boolean;
  lastError: string | null;
  rateLimit: RateLimitSnapshot | null;
  telemetry: RuntimeTelemetry;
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
  injectedWebSearch: boolean;
}
