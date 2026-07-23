import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { CODEX_AUTH_PATH, CODEX_OAUTH_CLIENT_ID, CODEX_OAUTH_REFRESH_URL } from "../constants.ts";
import { AppError } from "../errors.ts";
import { atomicWritePrivate, fileMtimeMs } from "../fs.ts";

const REFRESH_SAFETY_MS = 60_000;
const REFRESH_TIMEOUT_MS = 30_000;
const REFRESH_LOCK_TIMEOUT_MS = 35_000;

interface Tokens {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  account_id?: string;
  [key: string]: unknown;
}

interface AuthFile {
  tokens?: Tokens;
  last_refresh?: string | null;
  [key: string]: unknown;
}

export interface AuthSnapshot {
  accessToken: string;
  accountId: string;
  expiresAt: number | null;
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CodexAuthOptions {
  path?: string;
  lockPath?: string;
  fetchFn?: FetchFn;
  now?: () => number;
}

export class CodexAuth {
  private readonly path: string;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly lockPath: string;
  private cached: AuthFile | null = null;
  private cachedMtime: number | null = null;
  private refreshPromise: Promise<AuthSnapshot> | null = null;

  constructor(options: CodexAuthOptions = {}) {
    this.path = options.path ?? CODEX_AUTH_PATH;
    this.lockPath = options.lockPath ?? `${this.path}.cursor-codex-local.refresh.lock`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async snapshot(): Promise<AuthSnapshot> {
    return toSnapshot(await this.load(false));
  }

  async freshSnapshot(): Promise<AuthSnapshot> {
    const snapshot = await this.snapshot();
    if (snapshot.expiresAt === null || this.now() < snapshot.expiresAt - REFRESH_SAFETY_MS) return snapshot;
    return this.refresh(snapshot.accessToken);
  }

  async refreshAfterUnauthorized(failedAccessToken: string): Promise<AuthSnapshot> {
    const current = toSnapshot(await this.load(true));
    if (current.accessToken !== failedAccessToken) return current;
    return this.refresh(failedAccessToken);
  }

  private refresh(expectedAccessToken: string): Promise<AuthSnapshot> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.refreshOnce(expectedAccessToken).finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  private async refreshOnce(expectedAccessToken: string): Promise<AuthSnapshot> {
    const release = await acquireRefreshLock(this.lockPath);
    try {
      const initial = await this.load(true);
      const initialSnapshot = toSnapshot(initial);
      if (initialSnapshot.accessToken !== expectedAccessToken) return initialSnapshot;
      const refreshToken = initial.tokens?.refresh_token;
      if (typeof refreshToken !== "string" || !refreshToken) {
        throw new AppError(`Codex credentials at ${this.path} have no refresh token; run \`codex login\``, 401, "authentication_error");
      }

      const recoverRotatedCredentials = async (): Promise<AuthSnapshot | null> => {
        const recovered = await this.load(true);
        return credentialsChanged(initial, recovered) ? toSnapshot(recovered) : null;
      };
      let response: Response;
      try {
        response = await this.fetchFn(CODEX_OAUTH_REFRESH_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_id: CODEX_OAUTH_CLIENT_ID,
            grant_type: "refresh_token",
            refresh_token: refreshToken,
          }),
          signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
        });
      } catch {
        const recovered = await recoverRotatedCredentials();
        if (recovered) return recovered;
        throw new AppError("Codex token refresh request failed", 503, "authentication_error", null, null, true);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const recovered = await recoverRotatedCredentials();
        if (recovered) return recovered;
        const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        const status = response.status === 429 ? 429 : retryable ? 503 : 401;
        throw new AppError(
          `Codex token refresh failed with HTTP ${response.status}; run \`codex login\` if it persists`,
          status,
          "authentication_error",
          null,
          null,
          retryable,
        );
      }
      let refreshed: Record<string, unknown>;
      try {
        const value = await response.json() as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("response is not an object");
        refreshed = value as Record<string, unknown>;
      } catch {
        const recovered = await recoverRotatedCredentials();
        if (recovered) return recovered;
        throw new AppError("Codex token refresh returned invalid JSON", 502, "authentication_error", null, null, true);
      }
      if (typeof refreshed.access_token !== "string" || !refreshed.access_token) {
        throw new AppError("Codex token refresh returned no access token", 502, "authentication_error", null, null, true);
      }

      const disk = await this.load(true);
      if (credentialsChanged(initial, disk)) return toSnapshot(disk);

      const idToken = typeof refreshed.id_token === "string" ? refreshed.id_token : disk.tokens?.id_token;
      const tokens: Tokens = {
        ...disk.tokens,
        access_token: refreshed.access_token,
        refresh_token: typeof refreshed.refresh_token === "string" ? refreshed.refresh_token : refreshToken,
      };
      if (idToken) tokens.id_token = idToken;
      const accountId = extractAccountId(idToken) ?? disk.tokens?.account_id;
      if (accountId) tokens.account_id = accountId;
      const updated: AuthFile = {
        ...disk,
        tokens,
        last_refresh: new Date(this.now()).toISOString(),
      };
      await atomicWritePrivate(this.path, `${JSON.stringify(updated, null, 2)}\n`);
      this.cached = updated;
      this.cachedMtime = await fileMtimeMs(this.path);
      return toSnapshot(updated);
    } finally {
      await release();
    }
  }

  private async load(force: boolean): Promise<AuthFile> {
    let handle: FileHandle;
    try {
      handle = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AppError(`Codex credentials not found at ${this.path}; run \`codex login\``, 401, "authentication_error");
      }
      throw new AppError(`Could not securely open Codex credentials at ${this.path}: ${(error as Error).message}`, 401, "authentication_error");
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new AppError(`Codex credentials at ${this.path} are not a regular file`, 401, "authentication_error");
      const uid = process.getuid?.();
      if (uid !== undefined && info.uid !== uid) {
        throw new AppError(`Codex credentials at ${this.path} are not owned by the current user`, 401, "authentication_error");
      }
      if ((info.mode & 0o777) !== 0o600) await handle.chmod(0o600);
      const mtime = info.mtimeMs;
      if (!force && this.cached && mtime === this.cachedMtime) return this.cached;
      let parsed: AuthFile;
      try {
        parsed = JSON.parse(await handle.readFile("utf8")) as AuthFile;
      } catch (error) {
        throw new AppError(`Could not read Codex credentials at ${this.path}: ${(error as Error).message}`, 401, "authentication_error");
      }
      if (typeof parsed.tokens?.access_token !== "string" || !parsed.tokens.access_token) {
        throw new AppError(`Codex credentials at ${this.path} have no access token; run \`codex login\``, 401, "authentication_error");
      }
      this.cached = parsed;
      this.cachedMtime = mtime;
      return parsed;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(`Could not validate Codex credentials at ${this.path}: ${(error as Error).message}`, 401, "authentication_error");
    } finally {
      await handle.close().catch(() => {});
    }
  }
}

function toSnapshot(auth: AuthFile): AuthSnapshot {
  const accessToken = auth.tokens?.access_token;
  if (typeof accessToken !== "string" || !accessToken) throw new AppError("Codex access token is missing", 401, "authentication_error");
  const accountId = typeof auth.tokens?.account_id === "string" && auth.tokens.account_id
    ? auth.tokens.account_id
    : extractAccountId(auth.tokens?.id_token);
  if (!accountId) throw new AppError("Codex account id is missing; run `codex login`", 401, "authentication_error");
  return { accessToken, accountId, expiresAt: jwtExpiry(accessToken) };
}

function credentialsChanged(initial: AuthFile, current: AuthFile): boolean {
  return current.tokens?.access_token !== initial.tokens?.access_token
    || current.tokens?.refresh_token !== initial.tokens?.refresh_token;
}

function extractAccountId(token: unknown): string | null {
  const claims = decodeJwt(token);
  const auth = claims && typeof claims["https://api.openai.com/auth"] === "object"
    ? claims["https://api.openai.com/auth"] as Record<string, unknown> : null;
  return typeof auth?.chatgpt_account_id === "string" ? auth.chatgpt_account_id : null;
}

function jwtExpiry(token: string): number | null {
  const claims = decodeJwt(token);
  return typeof claims?.exp === "number" ? claims.exp * 1000 : null;
}

function decodeJwt(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function acquireRefreshLock(path: string): Promise<() => Promise<void>> {
  const owner = { pid: process.pid, token: crypto.randomUUID() };
  const deadline = Date.now() + REFRESH_LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    let created = false;
    try {
      await mkdir(path, { mode: 0o700 });
      created = true;
      await writeFile(join(path, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
      if ((await readLockOwner(path))?.token !== owner.token) throw new Error("Codex refresh lock ownership was lost");
      return async () => {
        if ((await readLockOwner(path))?.token === owner.token) await rm(path, { recursive: true, force: true });
      };
    } catch (error) {
      if (created) {
        await rm(path, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readLockOwner(path);
      if (existing && processIsAlive(existing.pid)) {
        await Bun.sleep(25);
        continue;
      }
      if (!existing && Date.now() - await lockMtime(path) < 2_000) {
        await Bun.sleep(25);
        continue;
      }
      const quarantine = `${path}.stale.${process.pid}.${crypto.randomUUID()}`;
      try {
        await rename(path, quarantine);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw renameError;
      }
      const moved = await readLockOwner(quarantine);
      if (existing?.token !== moved?.token && moved && processIsAlive(moved.pid)) {
        await rename(quarantine, path).catch(() => {});
        await Bun.sleep(25);
        continue;
      }
      await rm(quarantine, { recursive: true, force: true });
    }
  }
  throw new AppError("timed out waiting for another Codex token refresh", 503, "authentication_error", null, null, true);
}

async function readLockOwner(path: string): Promise<{ pid: number; token: string } | null> {
  try {
    const value = JSON.parse(await readFile(join(path, "owner.json"), "utf8")) as Record<string, unknown>;
    return Number.isSafeInteger(value.pid) && Number(value.pid) > 0 && typeof value.token === "string"
      ? { pid: Number(value.pid), token: value.token } : null;
  } catch {
    return null;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function lockMtime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return Date.now();
  }
}
