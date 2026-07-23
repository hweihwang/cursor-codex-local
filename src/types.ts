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
  verbose: boolean;
}

export interface RuntimeState {
  schemaVersion: 1;
  pid: number;
  port: number;
  startedAt: number;
  lastSeenAt: number;
  status: "starting" | "ready" | "error";
  tunnelUrl: string | null;
  customApiMode: boolean;
  lastError: string | null;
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
}
