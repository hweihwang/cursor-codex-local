import { describe, expect, test } from "bun:test";
import {
  buildsMatch,
  cursorEndpointMatches,
  leaderId,
  liveClientIds,
  normalizeHelperState,
  proxyBaseUrl,
  proxyIsReady,
  recordHelperHeartbeat,
  shouldToggleCursorApiMode,
  supportedExtensionHost,
} from "../extension/src/state.ts";

describe("Cursor helper coordination", () => {
  test("elects the lexicographically first live window", () => {
    const state = { schemaVersion: 1 as const, clients: {
      z: { lastSeenAt: 100 },
      a: { lastSeenAt: 99 },
      stale: { lastSeenAt: 1 },
    } };
    expect(liveClientIds(state, 100, 10)).toEqual(["a", "z"]);
    expect(leaderId(state, 100, 10)).toBe("a");
  });

  test("does not resurrect a stopped window after lock acquisition", () => {
    const state = { schemaVersion: 1 as const, clients: { other: { lastSeenAt: 100 } } };
    expect(recordHelperHeartbeat(state, "stopped", 101, 10, false, "build-1")).toEqual(state);
    expect(state.clients).toEqual({ other: { lastSeenAt: 100 } });
  });

  test("requires a ready, current proxy heartbeat", () => {
    const runtime = { schemaVersion: 1 as const, buildId: "build-1", pid: 1, port: 2, lastSeenAt: 100, status: "ready" as const, tunnelUrl: null };
    expect(proxyIsReady(runtime, 105, 10)).toBe(true);
    expect(proxyIsReady(runtime, 111, 10)).toBe(false);
    expect(proxyIsReady({ ...runtime, lastSeenAt: 116 }, 105, 10)).toBe(false);
    expect(proxyIsReady({ ...runtime, status: "error" }, 105, 10)).toBe(false);
    expect(proxyIsReady({ ...runtime, status: "draining" }, 105, 10)).toBe(false);
  });

  test("activates only in desktop Cursor on macOS", () => {
    expect(supportedExtensionHost("darwin", "Cursor")).toBeTrue();
    expect(supportedExtensionHost("darwin", "Cursor - Insiders")).toBeTrue();
    expect(supportedExtensionHost("darwin", "Cursor Preview Host")).toBeFalse();
    expect(supportedExtensionHost("darwin", "Visual Studio Code")).toBeFalse();
    expect(supportedExtensionHost("linux", "Cursor")).toBeFalse();
  });

  test("detects a stale Cursor endpoint after a quick-tunnel URL changes", () => {
    const runtime = {
      schemaVersion: 1 as const,
      buildId: "build-1",
      pid: 1,
      port: 4321,
      lastSeenAt: 100,
      status: "ready" as const,
      tunnelUrl: "https://new.trycloudflare.com",
    };
    expect(proxyBaseUrl(runtime)).toBe("https://new.trycloudflare.com/v1");
    expect(cursorEndpointMatches(runtime, "https://new.trycloudflare.com/v1/")).toBeTrue();
    expect(cursorEndpointMatches(runtime, "https://old.trycloudflare.com/v1")).toBeFalse();
    expect(cursorEndpointMatches({ ...runtime, tunnelUrl: null }, "http://127.0.0.1:4321/v1")).toBeTrue();
  });

  test("disables custom API mode until the Cursor endpoint matches", () => {
    const runtime = {
      schemaVersion: 1 as const,
      buildId: "build-1",
      pid: 1,
      port: 4321,
      lastSeenAt: 100,
      status: "ready" as const,
      tunnelUrl: "https://new.trycloudflare.com",
    };
    expect(shouldToggleCursorApiMode(runtime, {
      useOpenAIKey: true,
      openAIBaseUrl: "https://old.trycloudflare.com/v1",
    }, true)).toBeTrue();
    expect(shouldToggleCursorApiMode(runtime, {
      useOpenAIKey: false,
      openAIBaseUrl: "https://old.trycloudflare.com/v1",
    }, true)).toBeFalse();
    expect(shouldToggleCursorApiMode(runtime, {
      useOpenAIKey: false,
      openAIBaseUrl: "https://new.trycloudflare.com/v1",
    }, true)).toBeTrue();
    expect(shouldToggleCursorApiMode(runtime, {
      useOpenAIKey: true,
      openAIBaseUrl: "https://old.trycloudflare.com/v1",
    }, false)).toBeFalse();
    expect(shouldToggleCursorApiMode(null, {
      useOpenAIKey: true,
      openAIBaseUrl: "https://new.trycloudflare.com/v1",
    }, true)).toBeTrue();
    expect(shouldToggleCursorApiMode(null, {
      useOpenAIKey: false,
      openAIBaseUrl: "https://new.trycloudflare.com/v1",
    }, true)).toBeFalse();
  });

  test("repairs malformed multi-window state", () => {
    expect(normalizeHelperState({ schemaVersion: 1, clients: null })).toEqual({ schemaVersion: 1, clients: {} });
    expect(normalizeHelperState({ schemaVersion: 1, clients: { good: { lastSeenAt: 10 }, bad: {} } })).toEqual({
      schemaVersion: 1,
      clients: { good: { lastSeenAt: 10 } },
    });
    expect(normalizeHelperState({ schemaVersion: 1, clients: { current: { lastSeenAt: 10, buildId: "build-1" } } })).toEqual({
      schemaVersion: 1,
      clients: { current: { lastSeenAt: 10, buildId: "build-1" } },
    });
  });

  test("requires the helper and proxy build identities to match", () => {
    const runtime = {
      schemaVersion: 1 as const,
      buildId: "build-2",
      pid: 1,
      port: 4321,
      lastSeenAt: 100,
      status: "ready" as const,
      tunnelUrl: null,
    };
    expect(buildsMatch(runtime, "build-2")).toBeTrue();
    expect(buildsMatch(runtime, "build-1")).toBeFalse();
  });

});
