import { dirname, join } from "node:path";
import { BUILD_ID, parseBuildManifest } from "./build-id.ts";
import { APP_DIR, HEARTBEAT_INTERVAL_MS, MODE_PATH, RUNTIME_PATH } from "./constants.ts";
import { atomicWritePrivate, ensurePrivateDir, readTextIfExists, removeIfExists } from "./fs.ts";
import type { RateLimitSnapshot, ResponseTelemetry, RuntimeState, RuntimeTelemetry } from "./types.ts";

const RECENT_RESPONSES_LIMIT = 512;

export interface RuntimeHeartbeatOptions {
  appDir?: string;
  runtimePath?: string;
  modePath?: string;
  buildId?: string;
  buildManifestPath?: string;
  heartbeatIntervalMs?: number;
  onBuildMismatch?: (runningBuildId: string, availableBuildId: string) => void;
}

export class RuntimeHeartbeat {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pendingTick: Promise<void> | null = null;
  private pendingWrite: Promise<void> = Promise.resolve();
  private stopped = false;
  private state: RuntimeState;
  private readonly appDir: string;
  private readonly runtimePath: string;
  private readonly modePath: string;
  private readonly buildManifestPath: string;
  private readonly heartbeatIntervalMs: number;
  private readonly onBuildMismatch: RuntimeHeartbeatOptions["onBuildMismatch"];
  private upgradeRequested = false;

  constructor(port: number, options: RuntimeHeartbeatOptions = {}) {
    this.appDir = options.appDir ?? APP_DIR;
    this.runtimePath = options.runtimePath ?? RUNTIME_PATH;
    this.modePath = options.modePath ?? MODE_PATH;
    this.buildManifestPath = options.buildManifestPath ?? join(dirname(process.execPath), "build.json");
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.onBuildMismatch = options.onBuildMismatch;
    const now = Date.now();
    this.state = {
      schemaVersion: 1,
      buildId: options.buildId ?? BUILD_ID,
      pid: process.pid,
      port,
      startedAt: now,
      lastSeenAt: now,
      status: "starting",
      tunnelUrl: null,
      customApiMode: true,
      lastError: null,
      rateLimit: null,
      telemetry: emptyTelemetry(),
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await ensurePrivateDir(this.appDir);
    this.state.customApiMode = await readCustomApiMode(this.modePath);
    await this.write();
    this.timer = setInterval(() => this.scheduleTick(), this.heartbeatIntervalMs);
  }

  async ready(tunnelUrl: string | null): Promise<void> {
    this.state.status = "ready";
    this.state.tunnelUrl = tunnelUrl;
    this.state.lastError = null;
    await this.write();
  }

  async error(message: string): Promise<void> {
    this.state.status = "error";
    this.state.lastError = message;
    await this.write();
  }

  async rateLimit(snapshot: RateLimitSnapshot): Promise<void> {
    if (this.stopped) return;
    const previous = this.state.rateLimit;
    if (previous && snapshot.observedAt < previous.observedAt) return;
    this.state.rateLimit = structuredClone(snapshot);
    if (previous && sameRateLimitValues(previous, snapshot)) return;
    await this.write();
  }

  async response(snapshot: ResponseTelemetry): Promise<void> {
    if (this.stopped) return;
    const telemetry = this.state.telemetry;
    telemetry.completedResponses = addCount(telemetry.completedResponses, 1);
    if (snapshot.transport === "websocket") telemetry.websocketResponses = addCount(telemetry.websocketResponses, 1);
    if (snapshot.transport === "http") telemetry.httpResponses = addCount(telemetry.httpResponses, 1);
    telemetry.inputTokens = addCount(telemetry.inputTokens, snapshot.usage?.prompt_tokens);
    telemetry.cachedTokens = addCount(telemetry.cachedTokens, snapshot.usage?.prompt_tokens_details?.cached_tokens);
    telemetry.cacheWriteTokens = addCount(telemetry.cacheWriteTokens, snapshot.usage?.prompt_tokens_details?.cache_write_tokens);
    telemetry.outputTokens = addCount(telemetry.outputTokens, snapshot.usage?.completion_tokens);
    telemetry.reasoningTokens = addCount(telemetry.reasoningTokens, snapshot.usage?.completion_tokens_details?.reasoning_tokens);
    telemetry.clientToolCalls = addCount(telemetry.clientToolCalls, snapshot.output.clientToolCalls);
    telemetry.clientToolResults = addCount(telemetry.clientToolResults, snapshot.clientToolResults);
    telemetry.webSearchCalls = addCount(telemetry.webSearchCalls, snapshot.output.webSearchCalls);
    telemetry.urlCitations = addCount(telemetry.urlCitations, snapshot.output.urlCitations);
    telemetry.nativeWebSearchFallbacks = addCount(telemetry.nativeWebSearchFallbacks, snapshot.nativeWebSearchFallback ? 1 : 0);
    telemetry.suppressedClientWebSearchTools = addCount(
      telemetry.suppressedClientWebSearchTools,
      snapshot.suppressedClientWebSearchTools,
    );
    telemetry.replayedReasoningItems = addCount(telemetry.replayedReasoningItems, snapshot.replayedReasoningItems);
    const copy = structuredClone(snapshot);
    telemetry.lastResponse = copy;
    telemetry.recentResponses.push(copy);
    if (telemetry.recentResponses.length > RECENT_RESPONSES_LIMIT) {
      telemetry.recentResponses.splice(0, telemetry.recentResponses.length - RECENT_RESPONSES_LIMIT);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.pendingTick?.catch(() => {});
    await this.pendingWrite.catch(() => {});
    await removeIfExists(this.runtimePath);
  }

  private scheduleTick(): void {
    if (this.stopped || this.pendingTick) return;
    this.pendingTick = this.tick().finally(() => {
      this.pendingTick = null;
    });
    void this.pendingTick.catch(() => {});
  }

  private async tick(): Promise<void> {
    await this.checkForReplacement();
    this.state.customApiMode = await readCustomApiMode(this.modePath);
    this.state.lastSeenAt = Date.now();
    await this.write();
  }

  private async checkForReplacement(): Promise<void> {
    if (this.upgradeRequested || this.state.buildId === "development" || !this.onBuildMismatch) return;
    const raw = await readTextIfExists(this.buildManifestPath);
    if (!raw) return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return;
    }
    const available = replacementBuildId(this.state.buildId, value);
    if (!available) return;
    this.upgradeRequested = true;
    this.onBuildMismatch(this.state.buildId, available);
  }

  private async write(): Promise<void> {
    this.state.lastSeenAt = Date.now();
    const contents = `${JSON.stringify(this.state)}\n`;
    const pending = this.pendingWrite.catch(() => {}).then(() => atomicWritePrivate(this.runtimePath, contents));
    this.pendingWrite = pending;
    await pending;
  }
}

export async function readRuntimeState(path = RUNTIME_PATH): Promise<RuntimeState | null> {
  const raw = await readTextIfExists(path);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw) as RuntimeState;
    return state?.schemaVersion === 1 && typeof state.buildId === "string" && state.buildId.length > 0
      ? state
      : null;
  } catch {
    return null;
  }
}

export async function readCustomApiMode(path = MODE_PATH): Promise<boolean> {
  return (await readTextIfExists(path))?.trim() !== "builtins";
}

export async function writeCustomApiMode(enabled: boolean): Promise<void> {
  await atomicWritePrivate(MODE_PATH, enabled ? "local\n" : "builtins\n");
}

export function replacementBuildId(runningBuildId: string, manifest: unknown): string | null {
  const available = parseBuildManifest(manifest)?.buildId ?? null;
  return available && available !== runningBuildId ? available : null;
}

function emptyTelemetry(): RuntimeTelemetry {
  return {
    completedResponses: 0,
    websocketResponses: 0,
    httpResponses: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    clientToolCalls: 0,
    clientToolResults: 0,
    webSearchCalls: 0,
    urlCitations: 0,
    nativeWebSearchFallbacks: 0,
    suppressedClientWebSearchTools: 0,
    replayedReasoningItems: 0,
    lastResponse: null,
    recentResponses: [],
  };
}

function sameRateLimitValues(left: RateLimitSnapshot, right: RateLimitSnapshot): boolean {
  return left.limitName === right.limitName
    && left.primary.usedPercent === right.primary.usedPercent
    && left.primary.windowMinutes === right.primary.windowMinutes
    && left.primary.resetsAt === right.primary.resetsAt;
}

function addCount(current: number, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return current;
  return Math.min(Number.MAX_SAFE_INTEGER, current + Math.floor(value));
}
