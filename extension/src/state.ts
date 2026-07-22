export interface HelperClient {
  lastSeenAt: number;
}

export interface HelperState {
  schemaVersion: 1;
  clients: Record<string, HelperClient>;
}

export interface ProxyRuntime {
  schemaVersion: 1;
  pid: number;
  port: number;
  lastSeenAt: number;
  status: "starting" | "ready" | "error";
  tunnelUrl: string | null;
  customApiMode: boolean;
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

export function proxyIsReady(runtime: ProxyRuntime | null, now: number, staleMs: number): boolean {
  return !!runtime
    && runtime.schemaVersion === 1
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

export function normalizeHelperState(value: unknown): HelperState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { schemaVersion: 1, clients: {} };
  const raw = value as Partial<HelperState>;
  if (raw.schemaVersion !== 1 || !raw.clients || typeof raw.clients !== "object" || Array.isArray(raw.clients)) {
    return { schemaVersion: 1, clients: {} };
  }
  const clients: Record<string, HelperClient> = {};
  for (const [id, client] of Object.entries(raw.clients)) {
    if (client && typeof client === "object" && Number.isFinite((client as HelperClient).lastSeenAt)) {
      clients[id] = { lastSeenAt: (client as HelperClient).lastSeenAt };
    }
  }
  return { schemaVersion: 1, clients };
}
