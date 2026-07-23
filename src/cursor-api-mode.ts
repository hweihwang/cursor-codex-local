import { lstat, readFile } from "node:fs/promises";
import { CURSOR_STATE_DB_PATH, HELPER_STATE_PATH, HEARTBEAT_STALE_MS, MODE_PATH } from "./constants.ts";

const STORAGE_KEY = "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";
const RECONCILE_INTERVAL_MS = 5_000;

export interface CursorApiModeFallbackOptions {
  stateDbPath?: string;
  helperStatePath?: string;
  modePath?: string;
  intervalMs?: number;
  now?: () => number;
  onWarning?: (message: string) => void;
}

export class CursorApiModeFallback {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pending: Promise<void> | null = null;
  private endpoint: string | null = null;
  private stopped = false;

  constructor(private readonly options: CursorApiModeFallbackOptions = {}) {}

  async start(endpoint: string): Promise<void> {
    this.stopped = false;
    this.endpoint = normalizeEndpoint(endpoint);
    await this.schedule(true);
    this.timer = setInterval(() => void this.schedule(false), this.options.intervalMs ?? RECONCILE_INTERVAL_MS);
  }

  async setEndpoint(endpoint: string | null): Promise<void> {
    this.endpoint = endpoint === null ? null : normalizeEndpoint(endpoint);
    await this.schedule(true);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.pending?.catch(() => {});
  }

  private async schedule(wait: boolean): Promise<void> {
    if (this.stopped) return;
    if (this.pending) {
      if (wait) {
        await this.pending.catch(() => {});
        await this.schedule(true);
      }
      return;
    }
    this.pending = reconcileCursorApiMode(this.endpoint, this.options)
      .then(() => {})
      .catch((error) => {
        this.options.onWarning?.(`Cursor API-mode fallback failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.pending = null;
      });
    if (wait) await this.pending;
  }
}

export async function reconcileCursorApiMode(
  endpoint: string | null,
  options: CursorApiModeFallbackOptions = {},
): Promise<"enabled" | "disabled" | "unchanged" | "helper-active" | "unavailable"> {
  const now = options.now?.() ?? Date.now();
  if (await hasLiveHelper(options.helperStatePath ?? HELPER_STATE_PATH, now)) return "helper-active";
  const stateDbPath = options.stateDbPath ?? CURSOR_STATE_DB_PATH;
  if (!await trustedCursorDatabase(stateDbPath)) return "unavailable";
  const state = await readCursorApiState(stateDbPath);
  if (!state) return "unavailable";
  const localMode = await readLocalMode(options.modePath ?? MODE_PATH);
  const normalizedEndpoint = endpoint === null ? null : normalizeEndpoint(endpoint);
  const desired = localMode && normalizedEndpoint !== null && normalizeEndpoint(state.openAIBaseUrl) === normalizedEndpoint;
  if (state.useOpenAIKey === desired) return "unchanged";
  const endpointGuard = desired ? ` AND json_extract(value, '$.openAIBaseUrl') = ${sqlString(normalizedEndpoint)}` : "";
  await runSql(stateDbPath, `.timeout 2000
UPDATE ItemTable
SET value = json_set(value, '$.useOpenAIKey', json('${desired ? "true" : "false"}'))
WHERE key = ${sqlString(STORAGE_KEY)}
  AND json_valid(value)${endpointGuard};
`);
  const confirmed = await readCursorApiState(stateDbPath);
  if (confirmed?.useOpenAIKey !== desired) throw new Error("Cursor API-mode persistence did not settle");
  return desired ? "enabled" : "disabled";
}

async function readCursorApiState(path: string): Promise<{ useOpenAIKey: boolean; openAIBaseUrl: string | null } | null> {
  const output = await runSql(path, `.timeout 2000
SELECT json_object(
  'useOpenAIKey', json_extract(value, '$.useOpenAIKey'),
  'openAIBaseUrl', json_extract(value, '$.openAIBaseUrl')
)
FROM ItemTable
WHERE key = ${sqlString(STORAGE_KEY)} AND json_valid(value);
`, true);
  const raw = output.trim();
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const state = value as Record<string, unknown>;
  const useOpenAIKey = state.useOpenAIKey === true || state.useOpenAIKey === 1;
  const openAIBaseUrl = typeof state.openAIBaseUrl === "string" ? state.openAIBaseUrl : null;
  return { useOpenAIKey, openAIBaseUrl };
}

async function runSql(path: string, sql: string, readonly = false): Promise<string> {
  const process = Bun.spawn(
    ["/usr/bin/sqlite3", ...(readonly ? ["-readonly"] : []), path],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  process.stdin.write(sql);
  process.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`sqlite3 exited ${exitCode}: ${stderr.trim().slice(0, 256) || "unknown error"}`);
  return stdout;
}

async function hasLiveHelper(path: string, now: number): Promise<boolean> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return false;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const clients = (value as { clients?: unknown }).clients;
  if (!clients || typeof clients !== "object" || Array.isArray(clients)) return false;
  return Object.values(clients).some((client) => {
    if (!client || typeof client !== "object" || Array.isArray(client)) return false;
    const lastSeenAt = (client as { lastSeenAt?: unknown }).lastSeenAt;
    return typeof lastSeenAt === "number"
      && Number.isFinite(lastSeenAt)
      && now - lastSeenAt >= -HEARTBEAT_STALE_MS
      && now - lastSeenAt <= HEARTBEAT_STALE_MS;
  });
}

async function trustedCursorDatabase(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    const uid = process.getuid?.();
    return info.isFile() && !info.isSymbolicLink() && (uid === undefined || info.uid === uid);
  } catch {
    return false;
  }
}

async function readLocalMode(path: string): Promise<boolean> {
  try {
    return (await readFile(path, "utf8")).trim() !== "builtins";
  } catch {
    return true;
  }
}

function normalizeEndpoint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (
      (url.protocol !== "https:" && url.protocol !== "http:")
      || url.username
      || url.password
      || url.search
      || url.hash
    ) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
