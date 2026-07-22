import { readFile } from "node:fs/promises";
import { CODEX_AUTH_PATH, CODEX_OAUTH_CLIENT_ID, CODEX_OAUTH_REFRESH_URL } from "../constants.ts";
import { AppError } from "../errors.ts";
import { atomicWritePrivate, fileMtimeMs } from "../fs.ts";

const REFRESH_SAFETY_MS = 60_000;
const REFRESH_TIMEOUT_MS = 30_000;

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
  fetchFn?: FetchFn;
  now?: () => number;
}

export class CodexAuth {
  private readonly path: string;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private cached: AuthFile | null = null;
  private cachedMtime: number | null = null;
  private refreshPromise: Promise<AuthSnapshot> | null = null;

  constructor(options: CodexAuthOptions = {}) {
    this.path = options.path ?? CODEX_AUTH_PATH;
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
    const initial = await this.load(true);
    const initialSnapshot = toSnapshot(initial);
    if (initialSnapshot.accessToken !== expectedAccessToken) return initialSnapshot;
    const refreshToken = initial.tokens?.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken) {
      throw new AppError(`Codex credentials at ${this.path} have no refresh token; run \`codex login\``, 401, "authentication_error");
    }

    const response = await this.fetchFn(CODEX_OAUTH_REFRESH_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: CODEX_OAUTH_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AppError(`Codex token refresh failed with HTTP ${response.status}; run \`codex login\` if it persists`, 401, "authentication_error");
    }
    const refreshed = await response.json() as Record<string, unknown>;
    if (typeof refreshed.access_token !== "string" || !refreshed.access_token) {
      throw new AppError("Codex token refresh returned no access token", 502, "authentication_error");
    }

    const disk = await this.load(true);
    if (disk.tokens?.access_token !== initial.tokens?.access_token || disk.tokens?.refresh_token !== initial.tokens?.refresh_token) {
      return toSnapshot(disk);
    }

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
  }

  private async load(force: boolean): Promise<AuthFile> {
    const mtime = await fileMtimeMs(this.path);
    if (mtime === null) {
      throw new AppError(`Codex credentials not found at ${this.path}; run \`codex login\``, 401, "authentication_error");
    }
    if (!force && this.cached && mtime === this.cachedMtime) return this.cached;
    let parsed: AuthFile;
    try {
      parsed = JSON.parse(await readFile(this.path, "utf8")) as AuthFile;
    } catch (error) {
      throw new AppError(`Could not read Codex credentials at ${this.path}: ${(error as Error).message}`, 401, "authentication_error");
    }
    if (typeof parsed.tokens?.access_token !== "string" || !parsed.tokens.access_token) {
      throw new AppError(`Codex credentials at ${this.path} have no access token; run \`codex login\``, 401, "authentication_error");
    }
    this.cached = parsed;
    this.cachedMtime = mtime;
    return parsed;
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
