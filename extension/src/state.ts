export interface HelperClient {
  lastSeenAt: number;
  buildId?: string;
}

export interface HelperState {
  schemaVersion: 1;
  clients: Record<string, HelperClient>;
}

export interface ProxyRuntime {
  schemaVersion: 1;
  buildId: string;
  pid: number;
  port: number;
  lastSeenAt: number;
  status: "starting" | "ready" | "draining" | "error";
  tunnelUrl: string | null;
  customApiMode: boolean;
  rateLimit?: {
    providerId?: string;
    providerType?: "codex_subscription" | "openai_responses" | "openai_chat_completions";
    limitName: string | null;
    primary: {
      usedPercent: number;
      windowMinutes: number | null;
      resetsAt: number | null;
    };
    observedAt: number;
  } | null;
  telemetry?: {
    lastResponse?: {
      observedAt: number;
      providerId?: string;
      providerType?: "codex_subscription" | "openai_responses" | "openai_chat_completions";
      reasoningEffort?: string | null;
      transport: "http" | "websocket" | null;
      httpFallbackReason?: string | null;
      previousResponseReused?: boolean;
      websocketContinuation?: string | null;
      elapsedMs: number;
      firstOutputMs: number | null;
      replayedReasoningItems: number;
      clientToolResults: number;
      nativeWebSearchFallback?: boolean;
      suppressedClientWebSearchTools?: number;
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
      } | null;
      output: {
        clientToolCalls: number;
        webSearchCalls: number;
        urlCitations?: number;
      };
    } | null;
  };
}

export interface CursorApiState {
  useOpenAIKey?: boolean;
  openAIBaseUrl?: string | null;
}

export function liveClientIds(state: HelperState, now: number, staleMs: number): string[] {
  return Object.entries(state.clients)
    .filter(([, client]) => Number.isFinite(client.lastSeenAt) && now - client.lastSeenAt >= -staleMs && now - client.lastSeenAt <= staleMs)
    .map(([id]) => id)
    .sort();
}

export function leaderId(state: HelperState, now: number, staleMs: number): string | null {
  return liveClientIds(state, now, staleMs)[0] ?? null;
}

export function recordHelperHeartbeat(
  state: HelperState,
  windowId: string,
  now: number,
  staleMs: number,
  active: boolean,
  buildId: string,
): HelperState {
  if (!active) return state;
  state.clients = Object.fromEntries(
    Object.entries(state.clients).filter(([, client]) => now - client.lastSeenAt <= staleMs),
  );
  state.clients[windowId] = { lastSeenAt: now, buildId };
  return state;
}

export function proxyIsReady(runtime: ProxyRuntime | null, now: number, staleMs: number): boolean {
  return !!runtime
    && runtime.schemaVersion === 1
    && typeof runtime.buildId === "string"
    && runtime.buildId.length > 0
    && runtime.status === "ready"
    && Number.isSafeInteger(runtime.pid)
    && runtime.pid > 0
    && Number.isSafeInteger(runtime.port)
    && runtime.port >= 0
    && runtime.port <= 65535
    && Number.isFinite(runtime.lastSeenAt)
    && now - runtime.lastSeenAt >= -staleMs
    && now - runtime.lastSeenAt <= staleMs;
}

export function buildsMatch(runtime: ProxyRuntime | null, buildId: string): boolean {
  return !!runtime && runtime.buildId === buildId;
}

export function proxyBaseUrl(runtime: ProxyRuntime | null): string | null {
  if (!runtime) return null;
  return runtime.tunnelUrl ? `${runtime.tunnelUrl.replace(/\/$/, "")}/v1` : `http://127.0.0.1:${runtime.port}/v1`;
}

export function cursorEndpointMatches(runtime: ProxyRuntime | null, value: unknown): boolean {
  const expected = proxyBaseUrl(runtime);
  if (!expected || typeof value !== "string") return false;
  return normalizeEndpoint(value) === normalizeEndpoint(expected);
}

export function shouldToggleCursorApiMode(runtime: ProxyRuntime | null, current: CursorApiState | undefined, canRepair: boolean): boolean {
  if (!canRepair || typeof current?.useOpenAIKey !== "boolean") return false;
  return current.useOpenAIKey !== cursorEndpointMatches(runtime, current.openAIBaseUrl);
}

export function supportedExtensionHost(platform: NodeJS.Platform, appName: string): boolean {
  return platform === "darwin" && /^Cursor(?:\s+-\s+.+)?$/.test(appName.trim());
}

export function rateLimitSummary(runtime: ProxyRuntime | null, now: number, staleMs = 15 * 60 * 1_000): string | null {
  const snapshot = runtime?.rateLimit;
  const primary = snapshot?.primary;
  if (
    !snapshot
    || !primary
    || !Number.isFinite(snapshot.observedAt)
    || now - snapshot.observedAt < -staleMs
    || now - snapshot.observedAt > staleMs
    || !Number.isFinite(primary.usedPercent)
    || primary.usedPercent < 0
    || primary.usedPercent > 100
  ) return null;
  const name = safeRateLimitName(snapshot.limitName) ?? "Codex";
  let summary = `${name} primary limit: ${formatPercent(primary.usedPercent)}% used`;
  if (
    Number.isSafeInteger(primary.resetsAt)
    && primary.resetsAt! > 0
    && primary.resetsAt! * 1_000 <= 8_640_000_000_000_000
    && primary.resetsAt! * 1_000 > now
  ) {
    summary += `; resets ${formatResetTime(primary.resetsAt!, now)}`;
  }
  return summary;
}

export function responseTelemetrySummary(runtime: ProxyRuntime | null, now: number, staleMs = 15 * 60 * 1_000): string | null {
  const response = runtime?.telemetry?.lastResponse;
  if (
    !response
    || !Number.isFinite(response.observedAt)
    || now - response.observedAt < -staleMs
    || now - response.observedAt > staleMs
    || !Number.isFinite(response.elapsedMs)
    || response.elapsedMs < 0
  ) return null;
  const transport = response.transport === "websocket" ? "WS" : response.transport === "http" ? "HTTP" : "upstream";
  const provider = response.providerType === "openai_responses" ? "Responses"
    : response.providerType === "openai_chat_completions" ? "Chat"
      : "Codex";
  const details = [`Last ${provider}: ${transport}`, `${formatDuration(response.elapsedMs)} total`];
  if (typeof response.reasoningEffort === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(response.reasoningEffort)) {
    details.push(`${response.reasoningEffort} effort`);
  }
  if (response.previousResponseReused === true) details.push("WS continued");
  if (response.transport === "http" && typeof response.httpFallbackReason === "string") {
    details.push(`WS fallback: ${response.httpFallbackReason.replaceAll("_", " ")}`);
  }
  if (Number.isFinite(response.firstOutputMs) && response.firstOutputMs! >= 0) {
    details.push(`${formatDuration(response.firstOutputMs!)} first output`);
  }
  const input = validCount(response.usage?.prompt_tokens);
  const cached = validCount(response.usage?.prompt_tokens_details?.cached_tokens);
  if (input !== null && cached !== null) details.push(`${cached}/${input} cached`);
  const reasoning = validCount(response.usage?.completion_tokens_details?.reasoning_tokens);
  if (reasoning !== null) details.push(`${reasoning} reasoning`);
  const tools = validCount(response.output?.clientToolCalls);
  if (tools) details.push(`${tools} tool call${tools === 1 ? "" : "s"}`);
  const toolResults = validCount(response.clientToolResults);
  if (toolResults) details.push(`${toolResults} tool result${toolResults === 1 ? "" : "s"}`);
  const searches = validCount(response.output?.webSearchCalls);
  if (searches) details.push(`${searches} web search${searches === 1 ? "" : "es"}`);
  const citations = validCount(response.output?.urlCitations);
  if (citations) details.push(`${citations} citation${citations === 1 ? "" : "s"}`);
  const suppressedSearch = validCount(response.suppressedClientWebSearchTools);
  if (suppressedSearch) details.push("Cursor search blocked");
  if (response.nativeWebSearchFallback === true) details.push("native search fallback");
  const replayed = validCount(response.replayedReasoningItems);
  if (replayed) details.push(`${replayed} reasoning replay${replayed === 1 ? "" : "s"}`);
  return details.join("; ");
}

function normalizeEndpoint(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function safeRateLimitName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : null;
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return `${Math.round(milliseconds)}ms`;
  return `${Math.round(milliseconds / 100) / 10}s`;
}

function validCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function formatResetTime(epochSeconds: number, now: number): string {
  const reset = new Date(epochSeconds * 1_000);
  const current = new Date(now);
  const sameDay = reset.getFullYear() === current.getFullYear()
    && reset.getMonth() === current.getMonth()
    && reset.getDate() === current.getDate();
  return reset.toLocaleString([], sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function normalizeHelperState(value: unknown): HelperState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { schemaVersion: 1, clients: {} };
  const raw = value as Partial<HelperState>;
  if (raw.schemaVersion !== 1 || !raw.clients || typeof raw.clients !== "object" || Array.isArray(raw.clients)) {
    return { schemaVersion: 1, clients: {} };
  }
  const clients: Record<string, HelperClient> = {};
  for (const [id, client] of Object.entries(raw.clients)) {
    if (client && typeof client === "object" && Number.isFinite((client as HelperClient).lastSeenAt)) {
      const buildId = (client as HelperClient).buildId;
      clients[id] = {
        lastSeenAt: (client as HelperClient).lastSeenAt,
        ...(typeof buildId === "string" && buildId.length > 0 ? { buildId } : {}),
      };
    }
  }
  return { schemaVersion: 1, clients };
}
