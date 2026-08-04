import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProvidersConfig } from "../src/provider-config.ts";
import {
  RuntimeHeartbeat,
  readRuntimeState,
  replacementBuildId,
  runtimeIsFreshState,
  runtimeProviderSummaries,
  runtimeSnapshotForConfig,
} from "../src/runtime.ts";
import type { RuntimeState } from "../src/types.ts";

let directory: string | null = null;

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = null;
});

describe("runtime heartbeat", () => {
  test("rejects stale runtime and replaces config-mismatched provider summaries", () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "work",
      providers: [{
        id: "00000000-0000-4000-8000-000000000001",
        name: "Work",
        type: "openai_responses",
        baseUrl: "https://api.openai.com/v1",
        credentials: [{ id: "00000000-0000-4000-8000-000000000002", label: "Primary", source: "project_keychain" }],
        models: [{ alias: "work", upstreamModel: "gpt" }],
      }, {
        id: "00000000-0000-4000-8000-000000000003",
        name: "Home",
        type: "openai_responses",
        baseUrl: "https://api.example.com/v1",
        credentials: [{ id: "00000000-0000-4000-8000-000000000004", label: "Primary", source: "project_keychain" }],
        models: [{ alias: "home", upstreamModel: "gpt" }],
      }],
    });
    const now = 1_700_000_000_000;
    const runtime = {
      schemaVersion: 1,
      buildId: "build",
      pid: 123,
      port: 3210,
      startedAt: now - 1_000,
      lastSeenAt: now,
      status: "ready",
      tunnelUrl: null,
      lastError: null,
      rateLimit: null,
      telemetry: { recentResponses: [] },
      defaultModel: "work",
      providers: [{
        id: config.providers[0]!.id,
        name: "Work",
        type: "openai_responses",
        ready: true,
        reasonCode: null,
        reason: null,
        availableCredentials: 1,
        totalCredentials: 1,
        aliases: ["work"],
      }, {
        id: config.providers[1]!.id,
        name: "Home",
        type: "openai_responses",
        ready: true,
        reasonCode: null,
        reason: null,
        availableCredentials: 1,
        totalCredentials: 1,
        aliases: ["home"],
      }],
    } as unknown as RuntimeState;
    expect(runtimeIsFreshState(runtime, now)).toBeTrue();
    expect(runtimeProviderSummaries(config, runtime, now)?.[0]?.ready).toBeTrue();
    expect(runtimeProviderSummaries(config, {
      ...runtime,
      providers: [runtime.providers![0]!, runtime.providers![0]!],
    }, now)).toBeNull();
    expect(runtimeProviderSummaries(config, {
      ...runtime,
      providers: [runtime.providers![0]!, { ...runtime.providers![1]!, aliases: null }],
    } as unknown as RuntimeState, now)).toBeNull();
    for (const invalid of [
      { ready: "true" },
      { reasonCode: 1 },
      { reason: false },
      { availableCredentials: -1 },
      { availableCredentials: 2, totalCredentials: 1 },
      { totalCredentials: 1.5 },
    ]) {
      expect(runtimeProviderSummaries(config, {
        ...runtime,
        providers: [runtime.providers![0]!, { ...runtime.providers![1]!, ...invalid }],
      } as unknown as RuntimeState, now)).toBeNull();
    }
    expect(runtimeSnapshotForConfig(config, { ...runtime, lastSeenAt: now - 8_001 }, now)).toBeNull();
    const mismatch = runtimeSnapshotForConfig(config, {
      ...runtime,
      providers: [{ ...runtime.providers![0]!, aliases: ["old"] }],
    }, now);
    expect(mismatch?.status).toBe("ready");
    expect(mismatch?.providers?.[0]).toMatchObject({
      ready: false,
      reasonCode: "daemon_config_mismatch",
      aliases: ["work"],
    });
  });

  test("keeps runtime schema v1 while persisting additive provider, drain, and in-flight state", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    const heartbeat = new RuntimeHeartbeat(4321, {
      appDir: directory,
      runtimePath,
      heartbeatIntervalMs: 60_000,
    });
    await heartbeat.start();
    try {
      await heartbeat.providerState("work-model", [{
        id: "00000000-0000-4000-8000-000000000001",
        name: "Work",
        type: "openai_responses",
        ready: true,
        reasonCode: null,
        reason: null,
        availableCredentials: 1,
        totalCredentials: 1,
        aliases: ["work-model"],
      }]);
      await heartbeat.inFlightRequests(2);
      await heartbeat.draining();
      expect(await readRuntimeState(runtimePath)).toMatchObject({
        schemaVersion: 1,
        status: "draining",
        defaultModel: "work-model",
        inFlightRequests: 2,
        providers: [{ name: "Work", ready: true }],
      });
    } finally {
      await heartbeat.stop();
    }
  });

  test("publishes a structured recoverable tunnel issue and clears it on recovery", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    const heartbeat = new RuntimeHeartbeat(4321, {
      appDir: directory,
      runtimePath,
      heartbeatIntervalMs: 60_000,
    });
    await heartbeat.start();
    try {
      await heartbeat.error("quick tunnel timed out", "tunnel_unavailable");
      expect(await readRuntimeState(runtimePath)).toMatchObject({
        status: "error",
        lastError: "quick tunnel timed out",
        lastErrorCode: "tunnel_unavailable",
        lastErrorAt: expect.any(Number),
      });
      await heartbeat.ready("https://recovered.trycloudflare.com");
      expect(await readRuntimeState(runtimePath)).toMatchObject({
        status: "ready",
        tunnelUrl: "https://recovered.trycloudflare.com",
        lastError: null,
        lastErrorCode: null,
        lastErrorAt: null,
      });
    } finally {
      await heartbeat.stop();
    }
  });

  test("persists the latest rate-limit snapshot and removes it on stop", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    const heartbeat = new RuntimeHeartbeat(4321, {
      appDir: directory,
      runtimePath,
      heartbeatIntervalMs: 60_000,
    });
    const first = {
      limitName: "codex",
      primary: { usedPercent: 93, windowMinutes: 300, resetsAt: 1_800_000_000 },
      observedAt: 1_700_000_000_000,
    };
    const latest = {
      ...first,
      primary: { ...first.primary, usedPercent: 94 },
      observedAt: first.observedAt + 1,
    };
    await heartbeat.start();
    try {
      await Promise.all([heartbeat.rateLimit(first), heartbeat.rateLimit(latest)]);
      const state = await readRuntimeState(runtimePath);
      expect(state?.buildId).toBe("development");
      expect(state?.rateLimit).toEqual(latest);
    } finally {
      await heartbeat.stop();
    }
    expect(await readRuntimeState(runtimePath)).toBeNull();
  });

  test("recognizes only a valid different replacement build", () => {
    const running = "a".repeat(64);
    const replacement = "b".repeat(64);
    const manifest = {
      schemaVersion: 1,
      buildId: replacement,
      builtAt: "2026-07-23T00:00:00.000Z",
      bunVersion: "1.3.14",
    };
    expect(replacementBuildId(running, manifest)).toBe(replacement);
    expect(replacementBuildId(replacement, manifest)).toBeNull();
    expect(replacementBuildId(running, { ...manifest, buildId: "invalid" })).toBeNull();
  });

  test("rejects legacy runtime state without a build identity", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    await writeFile(runtimePath, JSON.stringify({ schemaVersion: 1, pid: 1 }));
    expect(await readRuntimeState(runtimePath)).toBeNull();
  });

  test("coalesces identical quota values while retaining the freshest observation", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    const heartbeat = new RuntimeHeartbeat(4321, {
      appDir: directory,
      runtimePath,
      heartbeatIntervalMs: 60_000,
    });
    const first = {
      limitName: "codex",
      primary: { usedPercent: 94, windowMinutes: 300, resetsAt: 1_800_000_000 },
      observedAt: 1_700_000_000_000,
    };
    await heartbeat.start();
    try {
      await heartbeat.rateLimit(first);
      const refreshed = { ...first, observedAt: first.observedAt + 1_000 };
      await heartbeat.rateLimit(refreshed);
      expect((await readRuntimeState(runtimePath))?.rateLimit).toEqual(first);
      await heartbeat.ready(null);
      expect((await readRuntimeState(runtimePath))?.rateLimit).toEqual(refreshed);
    } finally {
      await heartbeat.stop();
    }
  });

  test("ignores an older identical quota snapshot", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    const heartbeat = new RuntimeHeartbeat(4321, {
      appDir: directory,
      runtimePath,
      heartbeatIntervalMs: 60_000,
    });
    const latest = {
      limitName: "codex",
      primary: { usedPercent: 94, windowMinutes: 300, resetsAt: 1_800_000_000 },
      observedAt: 1_700_000_001_000,
    };
    await heartbeat.start();
    try {
      await heartbeat.rateLimit(latest);
      await heartbeat.rateLimit({ ...latest, observedAt: latest.observedAt - 1_000 });
      await heartbeat.ready(null);
      expect((await readRuntimeState(runtimePath))?.rateLimit).toEqual(latest);
    } finally {
      await heartbeat.stop();
    }
  });

  test("persists bounded response telemetry and session totals", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    const heartbeat = new RuntimeHeartbeat(4321, {
      appDir: directory,
      runtimePath,
      heartbeatIntervalMs: 60_000,
    });
    const response = {
      observedAt: 1_700_000_000_000,
      model: "ccl-gpt-5.6-sol-max",
      upstreamModel: "gpt-5.6-sol",
      reasoningEffort: "max",
      transport: "websocket" as const,
      httpFallbackReason: null,
      previousResponseReused: true,
      websocketContinuation: "reused" as const,
      replayedReasoningItems: 1,
      clientToolResults: 2,
      nativeWebSearchFallback: false,
      suppressedClientWebSearchTools: 1,
      elapsedMs: 8_000,
      firstOutputMs: 2_000,
      requestBytes: 42_000,
      contextWindowTokens: 1_000_000,
      upstreamAttempts: [
        { attempt: 1, transport: "http" as const, credentialPosition: 1, startedMs: 0, elapsedMs: 20, status: 401, outcome: "auth_error" as const, retryAfterMs: null },
        { attempt: 2, transport: "http" as const, credentialPosition: 2, startedMs: 20, elapsedMs: 30, status: 200, outcome: "succeeded" as const, retryAfterMs: null },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
        completion_tokens_details: { reasoning_tokens: 12 },
        cost: 0.25,
      },
      output: {
        clientToolCalls: 2,
        webSearchCalls: 1,
        urlCitations: 1,
      },
    };
    await heartbeat.start();
    try {
      await heartbeat.response(response);
      await heartbeat.response({
        ...response,
        transport: "http",
        httpFallbackReason: "websocket_unavailable",
        previousResponseReused: false,
        websocketContinuation: null,
        nativeWebSearchFallback: true,
        observedAt: response.observedAt + 1,
      });
      await heartbeat.response({
        ...response,
        terminalOutcome: "client_aborted",
        status: null,
        errorCode: "client_aborted",
        upstreamAttempts: [],
        usage: null,
        output: {
          clientToolCalls: 0,
          webSearchCalls: 0,
          urlCitations: 0,
        },
        observedAt: response.observedAt + 2,
      });
      expect((await readRuntimeState(runtimePath))?.telemetry.completedResponses).toBe(0);
      await heartbeat.ready(null);
      const telemetry = (await readRuntimeState(runtimePath))?.telemetry;
      expect(telemetry?.lastResponse?.terminalOutcome).toBe("client_aborted");
      expect(telemetry?.recentResponses).toHaveLength(3);
      expect(telemetry).toMatchObject({
        terminalRequests: 3,
        completedResponses: 2,
        clientAbortedRequests: 1,
        requestErrorResponses: 0,
        upstreamErrorResponses: 0,
        websocketResponses: 1,
        httpResponses: 1,
        inputTokens: 200,
        cachedTokens: 160,
        cacheWriteTokens: 20,
        outputTokens: 40,
        reasoningTokens: 24,
        clientToolCalls: 4,
        clientToolResults: 4,
        webSearchCalls: 2,
        urlCitations: 2,
        nativeWebSearchFallbacks: 1,
        suppressedClientWebSearchTools: 2,
        replayedReasoningItems: 2,
        usageResponses: 2,
        cacheUsageResponses: 2,
        reasoningUsageResponses: 2,
        firstOutputResponses: 2,
        failedUpstreamAttempts: 2,
        requestBytes: 126_000,
        providerCostResponses: 2,
        providerCost: 0.5,
      });
    } finally {
      await heartbeat.stop();
    }
  });
});
