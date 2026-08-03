import { describe, expect, test } from "bun:test";
import {
  confirmDestructiveUninstall,
  parseUninstallArguments,
  reconcileReadinessTransition,
  shutdownRuntime,
  stopServerGracefully,
} from "../src/main.ts";
import type { ProviderRuntimeSummary } from "../src/types.ts";

const provider = (ready: boolean): ProviderRuntimeSummary => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "Codex",
  type: "codex_subscription",
  ready,
  reasonCode: ready ? null : "codex_auth_invalid",
  reason: ready ? null : "Codex auth is missing",
  availableCredentials: null,
  totalCredentials: null,
  aliases: ["codex"],
});

describe("runtime readiness and shutdown orchestration", () => {
  test("requires explicit confirmation for destructive uninstall and supports noninteractive intent", async () => {
    expect(parseUninstallArguments([])).toEqual({ keepConfig: false, yes: false });
    expect(parseUninstallArguments(["--yes", "--keep-config"])).toEqual({ keepConfig: true, yes: true });
    expect(() => parseUninstallArguments(["--yes", "--yes"])).toThrow("duplicate option");
    expect(() => parseUninstallArguments(["--force"])).toThrow("unknown uninstall option");
    await expect(confirmDestructiveUninstall(
      { keepConfig: false, yes: false },
      { interactive: false },
    )).rejects.toThrow("rerun with --yes or use --keep-config");
    expect(await confirmDestructiveUninstall(
      { keepConfig: false, yes: false },
      { interactive: true, question: async () => "no" },
    )).toBeFalse();
    expect(await confirmDestructiveUninstall(
      { keepConfig: false, yes: false },
      { interactive: true, question: async () => "uninstall" },
    )).toBeTrue();
    expect(await confirmDestructiveUninstall(
      { keepConfig: false, yes: true },
      { interactive: false },
    )).toBeTrue();
    expect(await confirmDestructiveUninstall(
      { keepConfig: true, yes: false },
      { interactive: false },
    )).toBeTrue();
  });

  test("disables the endpoint at zero readiness and lazily publishes a tunnel on recovery", async () => {
    const events: string[] = [];
    const heartbeat = {
      providerState: async (_model: string | null, summaries: ProviderRuntimeSummary[], write: boolean) => {
        events.push(`providers:${summaries.filter((item) => item.ready).length}:${write}`);
      },
      error: async (message: string) => { events.push(`error:${message}`); },
      ready: async (url: string | null) => { events.push(`ready:${url}`); },
    };
    const cursorApiMode = {
      setEndpoint: async (endpoint: string | null) => { events.push(`endpoint:${endpoint}`); },
    };
    let ensureCalls = 0;
    let monitorStarts = 0;
    const disabled = await reconcileReadinessTransition({
      summaries: [provider(false)],
      previousReadyCount: 1,
      defaultModel: "codex",
      tunnelEnabled: true,
      heartbeat,
      cursorApiMode,
      ensureEndpoint: async () => { ensureCalls += 1; return "https://unused.example/v1"; },
      startTunnelMonitor: () => { monitorStarts += 1; },
    });
    expect(disabled).toBe(0);
    expect(events).toEqual([
      "providers:0:false",
      "error:No providers are ready",
      "endpoint:null",
    ]);
    expect(ensureCalls).toBe(0);

    events.length = 0;
    const deferred = await reconcileReadinessTransition({
      summaries: [provider(true)],
      previousReadyCount: disabled,
      defaultModel: "codex",
      tunnelEnabled: true,
      heartbeat,
      cursorApiMode,
      ensureEndpoint: async () => { ensureCalls += 1; return null; },
      startTunnelMonitor: () => { monitorStarts += 1; },
    });
    expect(deferred).toBe(0);
    expect(events).toEqual(["providers:1:false"]);
    expect(ensureCalls).toBe(1);
    expect(monitorStarts).toBe(0);

    events.length = 0;
    const recovered = await reconcileReadinessTransition({
      summaries: [provider(true)],
      previousReadyCount: deferred,
      defaultModel: "codex",
      tunnelEnabled: true,
      heartbeat,
      cursorApiMode,
      ensureEndpoint: async () => { ensureCalls += 1; return "https://tunnel.example/v1"; },
      startTunnelMonitor: () => { monitorStarts += 1; },
    });
    expect(recovered).toBe(1);
    expect(events).toEqual([
      "providers:1:false",
      "ready:https://tunnel.example",
      "endpoint:https://tunnel.example/v1",
    ]);
    expect(ensureCalls).toBe(2);
    expect(monitorStarts).toBe(1);
  });

  test("disables the endpoint even when a zero-readiness heartbeat write fails", async () => {
    const events: string[] = [];
    await expect(reconcileReadinessTransition({
      summaries: [provider(false)],
      previousReadyCount: 1,
      defaultModel: "codex",
      tunnelEnabled: true,
      heartbeat: {
        providerState: async () => { events.push("providers"); },
        error: async () => { events.push("error"); throw new Error("runtime write failed"); },
        ready: async () => {},
      },
      cursorApiMode: { setEndpoint: async (endpoint) => { events.push(`endpoint:${endpoint}`); } },
      ensureEndpoint: async () => "https://unused.example/v1",
      startTunnelMonitor: () => {},
    })).rejects.toThrow("runtime write failed");
    expect(events).toEqual(["providers", "error", "endpoint:null"]);
  });

  test("does not publish a recovered endpoint when readiness changes during the heartbeat write", async () => {
    const events: string[] = [];
    let publishable = true;
    const readyCount = await reconcileReadinessTransition({
      summaries: [provider(true)],
      previousReadyCount: 0,
      defaultModel: "codex",
      tunnelEnabled: true,
      heartbeat: {
        providerState: async () => { events.push("providers"); },
        error: async (message) => { events.push(`error:${message}`); },
        ready: async () => { events.push("ready"); publishable = false; },
      },
      cursorApiMode: { setEndpoint: async (endpoint) => { events.push(`endpoint:${endpoint}`); } },
      ensureEndpoint: async () => "https://recovered.example/v1",
      startTunnelMonitor: () => { events.push("monitor"); },
      canPublish: () => publishable,
    });
    expect(readyCount).toBe(0);
    expect(events).toEqual([
      "providers",
      "ready",
      "error:Provider endpoint publication was cancelled",
    ]);
  });

  test("rolls back a recovered endpoint when readiness changes during endpoint publication", async () => {
    const events: string[] = [];
    let publishable = true;
    const readyCount = await reconcileReadinessTransition({
      summaries: [provider(true)],
      previousReadyCount: 0,
      defaultModel: "codex",
      tunnelEnabled: true,
      heartbeat: {
        providerState: async () => { events.push("providers"); },
        error: async (message) => { events.push(`error:${message}`); },
        ready: async () => { events.push("ready"); },
      },
      cursorApiMode: {
        setEndpoint: async (endpoint) => {
          events.push(`endpoint:${endpoint}`);
          if (endpoint) publishable = false;
        },
      },
      ensureEndpoint: async () => "https://recovered.example/v1",
      startTunnelMonitor: () => { events.push("monitor"); },
      canPublish: () => publishable,
    });
    expect(readyCount).toBe(0);
    expect(events).toEqual([
      "providers",
      "ready",
      "endpoint:https://recovered.example/v1",
      "endpoint:null",
      "error:Provider endpoint publication was cancelled",
    ]);
  });

  test("rolls heartbeat state back when recovered endpoint publication throws", async () => {
    const events: string[] = [];
    await expect(reconcileReadinessTransition({
      summaries: [provider(true)],
      previousReadyCount: 0,
      defaultModel: "codex",
      tunnelEnabled: false,
      heartbeat: {
        providerState: async () => { events.push("providers"); },
        error: async (message) => { events.push(`error:${message}`); },
        ready: async () => { events.push("ready"); },
      },
      cursorApiMode: {
        setEndpoint: async (endpoint) => {
          events.push(`endpoint:${endpoint}`);
          if (endpoint) throw new Error("endpoint write failed");
        },
      },
      ensureEndpoint: async () => "http://127.0.0.1:1234/v1",
      startTunnelMonitor: () => { events.push("monitor"); },
    })).rejects.toThrow("endpoint write failed");
    expect(events).toEqual([
      "providers",
      "ready",
      "endpoint:http://127.0.0.1:1234/v1",
      "endpoint:null",
      "error:Provider endpoint publication was cancelled",
    ]);
  });

  test("an actual Bun graceful stop rejects new connections while an active request finishes", async () => {
    let enterSlow!: () => void;
    const slowEntered = new Promise<void>((resolve) => { enterSlow = resolve; });
    let releaseSlow!: () => void;
    const slowReleased = new Promise<void>((resolve) => { releaseSlow = resolve; });
    let acceptedRequests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        acceptedRequests += 1;
        if (new URL(request.url).pathname === "/slow") {
          enterSlow();
          await slowReleased;
          return new Response("finished");
        }
        return new Response("late");
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      const slow = fetch(`${origin}/slow`, {
        headers: { connection: "close" },
        signal: AbortSignal.timeout(2_000),
      });
      await slowEntered;
      let lateAccepted = false;
      const stopping = stopServerGracefully(server, async () => {
        try {
          const late = await fetch(`${origin}/late`, {
            headers: { connection: "close" },
            signal: AbortSignal.timeout(500),
          });
          lateAccepted = late.ok;
          await late.body?.cancel().catch(() => {});
        } catch {
          lateAccepted = false;
        } finally {
          releaseSlow();
        }
        return true;
      });
      const slowResponse = await slow;
      expect(await slowResponse.text()).toBe("finished");
      await stopping;
      expect(lateAccepted).toBeFalse();
      expect(acceptedRequests).toBe(1);
    } finally {
      releaseSlow();
      await server.stop(true);
    }
  });

  test("drains the server before stopping the tunnel and provider transports", async () => {
    const events: string[] = [];
    await shutdownRuntime({
      heartbeat: {
        draining: async () => { events.push("draining"); },
        stop: async () => { events.push("heartbeat-stop"); },
      },
      cursorApiMode: {
        setEndpoint: async (endpoint) => { events.push(`endpoint:${endpoint}`); },
        stop: async () => { events.push("cursor-stop"); },
      },
      server: {
        stop: async (force?: boolean) => { events.push(`server-stop:${force}`); },
      } as never,
      waitForDrain: async () => { events.push("drain-wait"); return true; },
      tunnel: {
        quiesce: async () => { events.push("tunnel-quiesce"); },
        stop: async () => { events.push("tunnel-stop"); },
      },
      registry: { close: () => { events.push("registry-close"); } },
    });
    expect(events).toEqual([
      "tunnel-quiesce",
      "draining",
      "endpoint:null",
      "server-stop:false",
      "drain-wait",
      "tunnel-stop",
      "registry-close",
      "cursor-stop",
      "heartbeat-stop",
    ]);
  });

  test("forces the server before stopping the tunnel when the drain deadline expires", async () => {
    const events: string[] = [];
    await shutdownRuntime({
      heartbeat: {
        draining: async () => { events.push("draining"); },
        stop: async () => { events.push("heartbeat-stop"); },
      },
      cursorApiMode: {
        setEndpoint: async (endpoint) => { events.push(`endpoint:${endpoint}`); },
        stop: async () => { events.push("cursor-stop"); },
      },
      server: {
        stop: async (force?: boolean) => { events.push(`server-stop:${force}`); },
      } as never,
      waitForDrain: async () => { events.push("drain-timeout"); return false; },
      tunnel: {
        quiesce: async () => { events.push("tunnel-quiesce"); },
        stop: async () => { events.push("tunnel-stop"); },
      },
      registry: { close: () => { events.push("registry-close"); } },
    });
    expect(events).toEqual([
      "tunnel-quiesce",
      "draining",
      "endpoint:null",
      "server-stop:false",
      "drain-timeout",
      "server-stop:true",
      "tunnel-stop",
      "registry-close",
      "cursor-stop",
      "heartbeat-stop",
    ]);
  });

  test("attempts every shutdown phase after earlier cleanup failures", async () => {
    const events: string[] = [];
    let caught: unknown;
    try {
      await shutdownRuntime({
        heartbeat: {
          draining: async () => { events.push("draining"); throw new Error("draining failed"); },
          stop: async () => { events.push("heartbeat-stop"); },
        },
        cursorApiMode: {
          setEndpoint: async (endpoint) => { events.push(`endpoint:${endpoint}`); },
          stop: async () => { events.push("cursor-stop"); },
        },
        server: {
          stop: async (force?: boolean) => { events.push(`server-stop:${force}`); },
        } as never,
        waitForDrain: async () => { events.push("drain-wait"); return true; },
        tunnel: {
          quiesce: async () => { events.push("tunnel-quiesce"); throw new Error("quiesce failed"); },
          stop: async () => { events.push("tunnel-stop"); },
        },
        registry: { close: () => { events.push("registry-close"); } },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toHaveLength(2);
    expect(events).toEqual([
      "tunnel-quiesce",
      "draining",
      "endpoint:null",
      "server-stop:false",
      "drain-wait",
      "tunnel-stop",
      "registry-close",
      "cursor-stop",
      "heartbeat-stop",
    ]);
  });
});
