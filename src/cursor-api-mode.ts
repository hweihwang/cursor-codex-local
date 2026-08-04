import { lstat, readFile } from "node:fs/promises";
import {
  CURSOR_API_MODE_LOCK_PATH,
  CURSOR_STATE_DB_PATH,
  HELPER_STATE_PATH,
  HEARTBEAT_STALE_MS,
} from "./constants.ts";
import { AppError } from "./errors.ts";
import { acquireProcessLock } from "./process-lock.ts";
import type { ProvidersConfig } from "./provider-config.ts";
import { runtimeProviderSummaries } from "./runtime.ts";
import type { RuntimeState } from "./types.ts";

const STORAGE_KEY = "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";
const EMPTY_DRAFT_KEY = "composerData:empty-state-draft";
const RECONCILE_INTERVAL_MS = 5_000;

export interface CursorApiModeFallbackOptions {
  stateDbPath?: string;
  helperStatePath?: string;
  lockPath?: string;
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

  async start(endpoint: string | null): Promise<void> {
    this.stopped = false;
    this.endpoint = endpoint === null ? null : normalizeEndpoint(endpoint);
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
  const release = await acquireCursorApiModeLock(options.lockPath ?? CURSOR_API_MODE_LOCK_PATH);
  try {
    const state = await readCursorConfigurationState(stateDbPath);
    if (!state) return "unavailable";
    const normalizedEndpoint = endpoint === null ? null : normalizeEndpoint(endpoint);
    const desired = normalizedEndpoint !== null && normalizeEndpoint(state.openAIBaseUrl) === normalizedEndpoint;
    if (state.useOpenAIKey === desired) return "unchanged";
    const endpointGuard = desired ? ` AND json_extract(value, '$.openAIBaseUrl') = ${sqlString(normalizedEndpoint)}` : "";
    await runSql(stateDbPath, `.timeout 2000
UPDATE ItemTable
SET value = json_set(value, '$.useOpenAIKey', json('${desired ? "true" : "false"}'))
WHERE key = ${sqlString(STORAGE_KEY)}
  AND json_valid(value)${endpointGuard};
`);
    const confirmed = await readCursorConfigurationState(stateDbPath);
    if (confirmed?.useOpenAIKey !== desired) throw new Error("Cursor API-mode persistence did not settle");
    return desired ? "enabled" : "disabled";
  } finally {
    await release();
  }
}

export interface CursorConfigurationState {
  useOpenAIKey: boolean;
  openAIBaseUrl: string | null;
  userAddedModels: string[];
  enabledModels: string[];
  disabledModels: string[];
  composerModel: string | null;
  composerSelectedModel: string | null;
  usedModels: string[];
  composerMaxMode: boolean;
  emptyDraftPresent: boolean;
  emptyDraftModel: string | null;
  emptyDraftSelectedModel: string | null;
  emptyDraftMaxMode: boolean;
}

export interface CursorConfigurationStatus {
  available: boolean;
  synchronized: boolean;
  reason: string | null;
  expectedBaseUrl: string | null;
  configuredBaseUrl: string | null;
  useOpenAIKey: boolean | null;
  missingModels: string[];
  defaultModel: string | null;
  defaultSelected: boolean;
  configuredMaxMode: boolean | null;
  expectedMaxMode: boolean;
}

export interface CursorConfigurationSyncResult extends CursorConfigurationStatus {
  changed: boolean;
  reloadRequired: boolean;
}

export interface CursorConfigurationApplyResult extends CursorConfigurationSyncResult {
  cursorRestarted: boolean;
}

export interface CursorConfigurationOptions {
  stateDbPath?: string;
  lockPath?: string;
  now?: number;
}

export interface CursorConfigurationApplyOptions extends CursorConfigurationOptions {
  refreshRuntime?: () => Promise<RuntimeState | null>;
  isCursorRunning?: () => Promise<boolean>;
  requestCursorQuit?: () => Promise<void>;
  openCursor?: () => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  exitTimeoutMs?: number;
}

export type AutomaticCursorConfigurationResult = "applied" | "unchanged" | "busy" | "unavailable";

export async function applyCursorConfigurationIfIdle(
  config: ProvidersConfig,
  runtime: RuntimeState | null,
  options: CursorConfigurationApplyOptions & { inFlightRequests: number },
): Promise<AutomaticCursorConfigurationResult> {
  if (options.inFlightRequests > 0) return "busy";
  const status = await inspectCursorConfiguration(config, runtime, options);
  if (!status.available) return "unavailable";
  if (status.synchronized) return "unchanged";
  await applyCursorConfiguration(config, runtime, options);
  return "applied";
}

export async function inspectCursorConfiguration(
  config: ProvidersConfig,
  runtime: RuntimeState | null,
  options: CursorConfigurationOptions = {},
): Promise<CursorConfigurationStatus> {
  const target = cursorConfigurationTarget(config, runtime, options.now ?? Date.now());
  const stateDbPath = options.stateDbPath ?? CURSOR_STATE_DB_PATH;
  if ("reason" in target) {
    const state = await trustedCursorDatabase(stateDbPath)
      ? await readCursorConfigurationState(stateDbPath).catch(() => null)
      : null;
    return unavailableCursorConfiguration(target.reason, config, null, state);
  }
  if (!await trustedCursorDatabase(stateDbPath)) {
    return unavailableCursorConfiguration("Cursor state database is unavailable or untrusted", config, target.baseUrl);
  }
  const state = await readCursorConfigurationState(stateDbPath).catch(() => null);
  if (!state) return unavailableCursorConfiguration("Cursor application state is missing or malformed", config, target.baseUrl);
  return cursorConfigurationStatus(target, state);
}

export async function synchronizeCursorConfiguration(
  config: ProvidersConfig,
  runtime: RuntimeState | null,
  options: CursorConfigurationOptions = {},
): Promise<CursorConfigurationSyncResult> {
  const target = cursorConfigurationTarget(config, runtime, options.now ?? Date.now());
  if ("reason" in target) throw new AppError(target.reason, 409, "cursor_configuration_unavailable");
  const stateDbPath = options.stateDbPath ?? CURSOR_STATE_DB_PATH;
  if (!await trustedCursorDatabase(stateDbPath)) {
    throw new AppError("Cursor state database is unavailable or untrusted", 409, "cursor_configuration_unavailable");
  }
  const release = await acquireCursorApiModeLock(options.lockPath ?? CURSOR_API_MODE_LOCK_PATH);
  try {
    const current = await readCursorConfigurationState(stateDbPath);
    if (!current) throw new AppError("Cursor application state is missing or malformed", 409, "cursor_configuration_unavailable");
    const before = cursorConfigurationStatus(target, current);
    if (before.synchronized) return { ...before, changed: false, reloadRequired: false };
    const selectedModels = [{ modelId: target.defaultModel, parameters: [] }];
    const aliases = JSON.stringify(target.aliases);
    const selectedAt = new Date(options.now ?? Date.now()).toISOString();
    await runSql(stateDbPath, `.timeout 2000
BEGIN IMMEDIATE;
UPDATE ItemTable
SET value = json_set(
  value,
  '$.useOpenAIKey', json('true'),
  '$.openAIBaseUrl', ${sqlString(target.baseUrl)},
  '$.aiSettings', json_set(
    CASE WHEN json_type(value, '$.aiSettings') = 'object'
      THEN json_extract(value, '$.aiSettings') ELSE json('{}') END,
    '$.userAddedModels', (
      SELECT json_group_array(model) FROM (
        SELECT model FROM (
          SELECT existing.value AS model, 0 AS source, CAST(existing.key AS INTEGER) AS position
          FROM json_each(CASE WHEN json_type(ItemTable.value, '$.aiSettings.userAddedModels') = 'array'
            THEN json_extract(ItemTable.value, '$.aiSettings.userAddedModels') ELSE json('[]') END) AS existing
          UNION ALL
          SELECT configured.value AS model, 1 AS source, CAST(configured.key AS INTEGER) AS position
          FROM json_each(json(${sqlString(aliases)})) AS configured
          WHERE NOT EXISTS (
            SELECT 1 FROM json_each(CASE WHEN json_type(ItemTable.value, '$.aiSettings.userAddedModels') = 'array'
              THEN json_extract(ItemTable.value, '$.aiSettings.userAddedModels') ELSE json('[]') END) AS existing
            WHERE existing.value = configured.value
          )
        ) ORDER BY source, position
      )
    ),
    '$.modelOverrideEnabled', (
      SELECT json_group_array(model) FROM (
        SELECT model FROM (
          SELECT existing.value AS model, 0 AS source, CAST(existing.key AS INTEGER) AS position
          FROM json_each(CASE WHEN json_type(ItemTable.value, '$.aiSettings.modelOverrideEnabled') = 'array'
            THEN json_extract(ItemTable.value, '$.aiSettings.modelOverrideEnabled') ELSE json('[]') END) AS existing
          UNION ALL
          SELECT configured.value AS model, 1 AS source, CAST(configured.key AS INTEGER) AS position
          FROM json_each(json(${sqlString(aliases)})) AS configured
          WHERE NOT EXISTS (
            SELECT 1 FROM json_each(CASE WHEN json_type(ItemTable.value, '$.aiSettings.modelOverrideEnabled') = 'array'
              THEN json_extract(ItemTable.value, '$.aiSettings.modelOverrideEnabled') ELSE json('[]') END) AS existing
            WHERE existing.value = configured.value
          )
        ) ORDER BY source, position
      )
    ),
    '$.modelOverrideDisabled', (
      SELECT json_group_array(existing.value)
      FROM json_each(CASE WHEN json_type(ItemTable.value, '$.aiSettings.modelOverrideDisabled') = 'array'
        THEN json_extract(ItemTable.value, '$.aiSettings.modelOverrideDisabled') ELSE json('[]') END) AS existing
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(json(${sqlString(aliases)})) AS configured
        WHERE configured.value = existing.value
      )
    ),
    '$.modelLastUsedAt', json_patch(
      CASE WHEN json_type(value, '$.aiSettings.modelLastUsedAt') = 'object'
        THEN json_extract(value, '$.aiSettings.modelLastUsedAt') ELSE json('{}') END,
      json_object(${sqlString(target.defaultModel)}, ${sqlString(selectedAt)})
    ),
    '$.modelConfig', json_set(
      CASE WHEN json_type(value, '$.aiSettings.modelConfig') = 'object'
        THEN json_extract(value, '$.aiSettings.modelConfig') ELSE json('{}') END,
      '$.composer', json_set(
        CASE WHEN json_type(value, '$.aiSettings.modelConfig.composer') = 'object'
          THEN json_extract(value, '$.aiSettings.modelConfig.composer') ELSE json('{}') END,
        '$.modelName', ${sqlString(target.defaultModel)},
        '$.selectedModels', json(${sqlString(JSON.stringify(selectedModels))}),
        '$.maxMode', json('${target.maxMode ? "true" : "false"}')
      )
    )
  )
)
WHERE key = ${sqlString(STORAGE_KEY)} AND json_valid(value);
UPDATE cursorDiskKV
SET value = json_set(
  value,
  '$.modelConfig', json_set(
    CASE WHEN json_type(value, '$.modelConfig') = 'object'
      THEN json_extract(value, '$.modelConfig') ELSE json('{}') END,
    '$.modelName', ${sqlString(target.defaultModel)},
    '$.selectedModels', json(${sqlString(JSON.stringify(selectedModels))}),
    '$.maxMode', json('${target.maxMode ? "true" : "false"}')
  )
)
WHERE key = ${sqlString(EMPTY_DRAFT_KEY)}
  AND json_valid(value)
  AND json_type(value) = 'object';
COMMIT;
`);
    const confirmed = await readCursorConfigurationState(stateDbPath);
    if (!confirmed) throw new Error("Cursor configuration persistence did not settle");
    const after = cursorConfigurationStatus(target, confirmed);
    if (!after.synchronized) throw new Error("Cursor configuration persistence did not settle");
    return { ...after, changed: true, reloadRequired: true };
  } finally {
    await release();
  }
}

export async function applyCursorConfiguration(
  config: ProvidersConfig,
  runtime: RuntimeState | null,
  options: CursorConfigurationApplyOptions = {},
): Promise<CursorConfigurationApplyResult> {
  const isRunning = options.isCursorRunning ?? cursorIsRunning;
  const open = options.openCursor ?? openCursor;
  const wasRunning = await isRunning();
  if (wasRunning) {
    await (options.requestCursorQuit ?? requestCursorQuit)();
    const deadline = Date.now() + (options.exitTimeoutMs ?? 30_000);
    while (await isRunning()) {
      if (Date.now() >= deadline) {
        throw new AppError("Cursor did not quit; finish any save prompt and try again", 409, "cursor_configuration_unavailable");
      }
      await (options.sleep ?? Bun.sleep)(100);
    }
  }
  let result: CursorConfigurationSyncResult;
  try {
    const currentRuntime = options.refreshRuntime ? await options.refreshRuntime() : runtime;
    result = await synchronizeCursorConfiguration(config, currentRuntime, options);
  } catch (error) {
    if (wasRunning) await open().catch(() => {});
    throw error;
  }
  if (wasRunning) {
    try {
      await open();
    } catch (error) {
      throw new AppError(
        `Cursor configuration was saved, but Cursor could not be reopened: ${safeProcessError(error)}`,
        500,
        "cursor_reopen_failed",
      );
    }
  }
  return { ...result, reloadRequired: false, cursorRestarted: wasRunning };
}

async function readCursorConfigurationState(path: string): Promise<CursorConfigurationState | null> {
  const output = await runSql(path, `.timeout 2000
SELECT json_object(
  'useOpenAIKey', json_extract(value, '$.useOpenAIKey'),
  'openAIBaseUrl', json_extract(value, '$.openAIBaseUrl'),
  'userAddedModels', json(CASE
    WHEN json_type(value, '$.aiSettings.userAddedModels') = 'array'
    THEN json_extract(value, '$.aiSettings.userAddedModels')
    ELSE '[]'
  END),
  'enabledModels', json(CASE
    WHEN json_type(value, '$.aiSettings.modelOverrideEnabled') = 'array'
    THEN json_extract(value, '$.aiSettings.modelOverrideEnabled')
    ELSE '[]'
  END),
  'disabledModels', json(CASE
    WHEN json_type(value, '$.aiSettings.modelOverrideDisabled') = 'array'
    THEN json_extract(value, '$.aiSettings.modelOverrideDisabled')
    ELSE '[]'
  END),
  'composerModel', json_extract(value, '$.aiSettings.modelConfig.composer.modelName'),
  'composerSelectedModel', json_extract(value, '$.aiSettings.modelConfig.composer.selectedModels[0].modelId'),
  'usedModels', (
    SELECT json_group_array(recent.key)
    FROM json_each(CASE WHEN json_type(ItemTable.value, '$.aiSettings.modelLastUsedAt') = 'object'
      THEN json_extract(ItemTable.value, '$.aiSettings.modelLastUsedAt') ELSE json('{}') END) AS recent
    WHERE recent.type = 'text' AND datetime(recent.value) IS NOT NULL
  ),
  'composerMaxMode', json_extract(value, '$.aiSettings.modelConfig.composer.maxMode'),
  'emptyDraftPresent', EXISTS(SELECT 1 FROM cursorDiskKV WHERE key = ${sqlString(EMPTY_DRAFT_KEY)}),
  'emptyDraftValid', NOT EXISTS(SELECT 1 FROM cursorDiskKV WHERE key = ${sqlString(EMPTY_DRAFT_KEY)})
    OR EXISTS(
      SELECT 1 FROM cursorDiskKV
      WHERE key = ${sqlString(EMPTY_DRAFT_KEY)} AND json_valid(value) AND json_type(value) = 'object'
    ),
  'emptyDraftModel', (
    SELECT json_extract(value, '$.modelConfig.modelName')
    FROM cursorDiskKV WHERE key = ${sqlString(EMPTY_DRAFT_KEY)} AND json_valid(value)
  ),
  'emptyDraftSelectedModel', (
    SELECT json_extract(value, '$.modelConfig.selectedModels[0].modelId')
    FROM cursorDiskKV WHERE key = ${sqlString(EMPTY_DRAFT_KEY)} AND json_valid(value)
  ),
  'emptyDraftMaxMode', (
    SELECT json_extract(value, '$.modelConfig.maxMode')
    FROM cursorDiskKV WHERE key = ${sqlString(EMPTY_DRAFT_KEY)} AND json_valid(value)
  )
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
  if (
    !Array.isArray(state.userAddedModels) || !state.userAddedModels.every((model) => typeof model === "string")
    || !Array.isArray(state.enabledModels) || !state.enabledModels.every((model) => typeof model === "string")
    || !Array.isArray(state.disabledModels) || !state.disabledModels.every((model) => typeof model === "string")
    || !Array.isArray(state.usedModels) || !state.usedModels.every((model) => typeof model === "string")
  ) return null;
  const composerModel = typeof state.composerModel === "string" ? state.composerModel : null;
  const composerSelectedModel = typeof state.composerSelectedModel === "string" ? state.composerSelectedModel : null;
  const composerMaxMode = state.composerMaxMode === true || state.composerMaxMode === 1;
  const emptyDraftPresent = state.emptyDraftPresent === true || state.emptyDraftPresent === 1;
  const emptyDraftValid = state.emptyDraftValid === true || state.emptyDraftValid === 1;
  if (!emptyDraftValid) return null;
  const emptyDraftModel = typeof state.emptyDraftModel === "string" ? state.emptyDraftModel : null;
  const emptyDraftSelectedModel = typeof state.emptyDraftSelectedModel === "string" ? state.emptyDraftSelectedModel : null;
  const emptyDraftMaxMode = state.emptyDraftMaxMode === true || state.emptyDraftMaxMode === 1;
  return {
    useOpenAIKey,
    openAIBaseUrl,
    userAddedModels: state.userAddedModels,
    enabledModels: state.enabledModels,
    disabledModels: state.disabledModels,
    composerModel,
    composerSelectedModel,
    usedModels: state.usedModels,
    composerMaxMode,
    emptyDraftPresent,
    emptyDraftModel,
    emptyDraftSelectedModel,
    emptyDraftMaxMode,
  };
}

interface CursorConfigurationTarget {
  baseUrl: string;
  aliases: string[];
  defaultModel: string;
  maxMode: boolean;
}

function cursorConfigurationTarget(
  config: ProvidersConfig,
  runtime: RuntimeState | null,
  now: number,
): CursorConfigurationTarget | { reason: string } {
  const summaries = runtimeProviderSummaries(config, runtime, now);
  if (!runtime || runtime.status !== "ready" || !summaries) return { reason: "The bridge runtime is not ready for the current provider configuration" };
  if (!runtime.tunnelUrl) return { reason: "The bridge has no active Cloudflare tunnel endpoint" };
  if (!config.defaultModel) return { reason: "No default bridge model is configured" };
  const defaultModel = config.defaultModel;
  const defaultProvider = summaries.find((provider) => provider.aliases.includes(defaultModel));
  if (!defaultProvider?.ready) return { reason: `The default model ${defaultModel} is not ready` };
  const defaultModelConfig = config.providers.flatMap((provider) => provider.models).find((model) => model.alias === defaultModel)!;
  let tunnel: URL;
  try {
    tunnel = new URL(runtime.tunnelUrl);
  } catch {
    return { reason: "The bridge tunnel endpoint is invalid" };
  }
  if (tunnel.protocol !== "https:" || tunnel.username || tunnel.password || tunnel.pathname !== "/" || tunnel.search || tunnel.hash) {
    return { reason: "The bridge tunnel endpoint is invalid" };
  }
  return {
    baseUrl: `${tunnel.origin}/v1`,
    aliases: config.providers.flatMap((provider) => provider.models.map((model) => model.alias)),
    defaultModel,
    maxMode: defaultModelConfig.cursorMaxMode === true,
  };
}

function cursorConfigurationStatus(target: CursorConfigurationTarget, state: CursorConfigurationState): CursorConfigurationStatus {
  const missingModels = target.aliases.filter((alias) => !state.userAddedModels.includes(alias)
    || !state.enabledModels.includes(alias)
    || state.disabledModels.includes(alias));
  const defaultSelected = state.composerModel === target.defaultModel
    && state.composerSelectedModel === target.defaultModel
    && (!state.emptyDraftPresent || (
      state.emptyDraftModel === target.defaultModel
      && state.emptyDraftSelectedModel === target.defaultModel
    ));
  const synchronized = state.useOpenAIKey
    && normalizeEndpoint(state.openAIBaseUrl) === normalizeEndpoint(target.baseUrl)
    && missingModels.length === 0
    && defaultSelected
    && state.usedModels.includes(target.defaultModel)
    && state.composerMaxMode === target.maxMode
    && (!state.emptyDraftPresent || state.emptyDraftMaxMode === target.maxMode);
  return {
    available: true,
    synchronized,
    reason: synchronized ? null : "Cursor settings do not match the active bridge",
    expectedBaseUrl: target.baseUrl,
    configuredBaseUrl: state.openAIBaseUrl,
    useOpenAIKey: state.useOpenAIKey,
    missingModels,
    defaultModel: target.defaultModel,
    defaultSelected,
    configuredMaxMode: state.composerMaxMode,
    expectedMaxMode: target.maxMode,
  };
}

function unavailableCursorConfiguration(
  reason: string,
  config: ProvidersConfig,
  expectedBaseUrl: string | null = null,
  state: CursorConfigurationState | null = null,
): CursorConfigurationStatus {
  const defaultModel = config.defaultModel;
  const aliases = config.providers.flatMap((provider) => provider.models.map((model) => model.alias));
  const expectedMaxMode = config.providers.flatMap((provider) => provider.models)
    .find((model) => model.alias === defaultModel)?.cursorMaxMode === true;
  return {
    available: false,
    synchronized: false,
    reason,
    expectedBaseUrl,
    configuredBaseUrl: state?.openAIBaseUrl ?? null,
    useOpenAIKey: state?.useOpenAIKey ?? null,
    missingModels: state ? aliases.filter((alias) => !state.userAddedModels.includes(alias)
      || !state.enabledModels.includes(alias)
      || state.disabledModels.includes(alias)) : [],
    defaultModel,
    defaultSelected: !!state && !!defaultModel && state.composerModel === defaultModel
      && state.composerSelectedModel === defaultModel
      && (!state.emptyDraftPresent || state.emptyDraftModel === defaultModel && state.emptyDraftSelectedModel === defaultModel),
    configuredMaxMode: state?.composerMaxMode ?? null,
    expectedMaxMode,
  };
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

async function acquireCursorApiModeLock(path: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + 2_500;
  while (true) {
    try {
      return await acquireProcessLock(path);
    } catch (error) {
      if (!String(error).includes("another cursor-codex-local process is running") || Date.now() >= deadline) throw error;
      await Bun.sleep(25);
    }
  }
}

async function cursorIsRunning(): Promise<boolean> {
  if (process.platform !== "darwin") throw new Error("Cursor configuration apply currently supports macOS only");
  const child = Bun.spawn(["/usr/bin/pgrep", "-x", "Cursor"], { stdout: "ignore", stderr: "ignore" });
  const exitCode = await child.exited;
  if (exitCode === 0) return true;
  if (exitCode === 1) return false;
  throw new Error(`could not inspect the Cursor process (pgrep exited ${exitCode})`);
}

async function requestCursorQuit(): Promise<void> {
  await runProcess(["/usr/bin/osascript", "-e", 'tell application "Cursor" to quit'], "quit Cursor");
}

async function openCursor(): Promise<void> {
  await runProcess(["/usr/bin/open", "-a", "Cursor"], "reopen Cursor");
}

async function runProcess(command: string[], action: string): Promise<void> {
  const child = Bun.spawn(command, { stdout: "ignore", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exitCode !== 0) throw new Error(`could not ${action}: ${stderr.trim().slice(0, 256) || `process exited ${exitCode}`}`);
}

function safeProcessError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replaceAll(/[\x00-\x1f\x7f]/g, " ").slice(0, 256);
}
