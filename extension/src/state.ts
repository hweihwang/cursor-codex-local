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

function normalizeEndpoint(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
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
