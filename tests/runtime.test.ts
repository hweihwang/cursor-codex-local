import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeHeartbeat, readRuntimeState, replacementBuildId } from "../src/runtime.ts";

let directory: string | null = null;

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = null;
});

describe("runtime heartbeat", () => {
  test("persists the latest rate-limit snapshot and removes it on stop", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-runtime-"));
    const runtimePath = join(directory, "runtime.json");
    const heartbeat = new RuntimeHeartbeat(4321, {
      appDir: directory,
      runtimePath,
      modePath: join(directory, "mode"),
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
      modePath: join(directory, "mode"),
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
      modePath: join(directory, "mode"),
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
      modePath: join(directory, "mode"),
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
      cacheMode: "key-only",
      cacheFallback: false,
      responsesLiteHeader: false,
      turnStateReused: true,
      turnStateReceived: false,
      replayedReasoningItems: 1,
      clientToolResults: 2,
      nativeWebSearchAvailable: true,
      nativeWebSearchInjected: true,
      nativeWebSearchFallback: false,
      suppressedClientWebSearchTools: 1,
      elapsedMs: 8_000,
      firstOutputMs: 2_000,
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
        completion_tokens_details: { reasoning_tokens: 12 },
      },
      output: {
        items: 3,
        clientToolCalls: 2,
        webSearchCalls: 1,
        urlCitations: 1,
        reasoningItems: 1,
        encryptedReasoningItems: 1,
        reasoningSummaries: 1,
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
      expect((await readRuntimeState(runtimePath))?.telemetry.completedResponses).toBe(0);
      await heartbeat.ready(null);
      const telemetry = (await readRuntimeState(runtimePath))?.telemetry;
      expect(telemetry?.lastResponse?.transport).toBe("http");
      expect(telemetry?.recentResponses).toHaveLength(2);
      expect(telemetry).toMatchObject({
        completedResponses: 2,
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
      });
    } finally {
      await heartbeat.stop();
    }
  });
});
