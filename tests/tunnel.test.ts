import { describe, expect, test } from "bun:test";
import { cloudflaredArgs, cloudflaredErrorSummary, connectTunnelWithRetry, extractQuickTunnelUrl, hasRegisteredTunnelConnection, namedTunnelArgs, TunnelSupervisor, waitForQuickTunnelBoundary, type RunningTunnel } from "../src/tunnel.ts";

describe("quick tunnel", () => {
  test("ignores ambient Cloudflare configuration", () => {
    expect(cloudflaredArgs(4321)).toEqual([
      "tunnel", "--url", "http://127.0.0.1:4321",
      "--config", "/dev/null",
      "--edge-ip-version", "4",
      "--no-autoupdate",
    ]);
  });

  test("runs a stable tunnel by UUID without ambient ingress configuration", () => {
    expect(namedTunnelArgs(4321, "11111111-1111-4111-8111-111111111111")).toEqual([
      "tunnel", "--config", "/dev/null", "--no-autoupdate",
      "run", "--url", "http://127.0.0.1:4321", "11111111-1111-4111-8111-111111111111",
    ]);
  });

  test("accepts only valid quick-tunnel URLs", () => {
    expect(extractQuickTunnelUrl("INF +https://valid-name.trycloudflare.com ready")).toBe("https://valid-name.trycloudflare.com");
    expect(extractQuickTunnelUrl("https://trycloudflare.com.evil.example")).toBeNull();
    expect(hasRegisteredTunnelConnection("INF Registered tunnel connection connIndex=0")).toBeTrue();
  });

  test("retains a redacted cloudflared startup diagnostic", () => {
    expect(cloudflaredErrorSummary(
      '2026-07-23T12:00:00Z ERR Failed to request quick tunnel error="Too Many Requests" token=private connIndex=0',
    )).toBe("Too Many Requests");
    expect(cloudflaredErrorSummary("routine informational output")).toBeNull();
  });

  test("waits for public health and authenticated-route protection", async () => {
    const paths: string[] = [];
    let calls = 0;
    await waitForQuickTunnelBoundary("https://unit.trycloudflare.com", {
      expectedInstanceNonce: "instance-1",
      timeoutMs: 100,
      retryMs: 1,
      fetchFn: async (input) => {
        calls += 1;
        if (calls === 1) throw new Error("DNS not ready");
        const path = new URL(String(input)).pathname;
        paths.push(path);
        return path === "/health"
          ? Response.json({ status: "ok", instance_nonce: "instance-1" })
          : new Response(null, { status: 401 });
      },
    });
    expect(paths).toEqual(["/health", "/v1/models"]);
  });

  test("can abandon an unpublished hostname without poisoning later retries", async () => {
    let calls = 0;
    await expect(waitForQuickTunnelBoundary("https://missing.trycloudflare.com", {
      expectedInstanceNonce: "instance-1",
      timeoutMs: 1_000,
      failFastOnDnsError: true,
      fetchFn: async () => {
        calls += 1;
        throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      },
    })).rejects.toThrow("not published to DNS");
    expect(calls).toBe(1);
  });

  test("rejects a healthy route served by another proxy process", async () => {
    let modelCalls = 0;
    await expect(waitForQuickTunnelBoundary("https://stale.trycloudflare.com", {
      expectedInstanceNonce: "current-instance",
      timeoutMs: 15,
      retryMs: 1,
      fetchFn: async (input) => {
        if (new URL(String(input)).pathname === "/health") {
          return Response.json({ status: "ok", instance_nonce: "stale-instance" });
        }
        modelCalls += 1;
        return new Response(null, { status: 401 });
      },
    })).rejects.toThrow("different proxy instance");
    expect(modelCalls).toBe(0);
  });

  test("retries initial tunnel startup without exiting the proxy", async () => {
    const replacement = fakeTunnel();
    const unavailable: string[] = [];
    const delays: number[] = [];
    let attempts = 0;
    const connected = await connectTunnelWithRetry({
      signal: new AbortController().signal,
      connect: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error(`attempt ${attempts}`);
        return { tunnel: replacement.tunnel, url: "https://ready.trycloudflare.com" };
      },
      onUnavailable: (message) => { unavailable.push(message); },
      sleep: async (milliseconds) => { delays.push(milliseconds); },
      initialDelayMs: 100,
      maxDelayMs: 1_000,
    });
    expect(connected?.url).toBe("https://ready.trycloudflare.com");
    expect(attempts).toBe(3);
    expect(delays).toEqual([100, 200]);
    expect(unavailable).toEqual([
      "Cloudflare tunnel startup failed: attempt 1",
      "Cloudflare tunnel startup failed: attempt 2",
    ]);
  });

  test("stops initial tunnel retries when the proxy shuts down", async () => {
    const shutdown = new AbortController();
    let sleeps = 0;
    const connected = await connectTunnelWithRetry({
      signal: shutdown.signal,
      connect: async () => {
        shutdown.abort(new Error("replacement requested"));
        throw new Error("startup interrupted");
      },
      onUnavailable: () => { throw new Error("observer should not run"); },
      sleep: async () => { sleeps += 1; },
    });
    expect(connected).toBeNull();
    expect(sleeps).toBe(0);
  });

  test("waits for an in-flight initial unavailability publication before shutdown completes", async () => {
    const shutdown = new AbortController();
    let enterPublication!: () => void;
    const publicationEntered = new Promise<void>((resolve) => { enterPublication = resolve; });
    let releasePublication!: () => void;
    const publicationReleased = new Promise<void>((resolve) => { releasePublication = resolve; });
    let sleeps = 0;
    const connected = connectTunnelWithRetry({
      signal: shutdown.signal,
      connect: async () => { throw new Error("offline"); },
      onUnavailable: async () => {
        enterPublication();
        await publicationReleased;
      },
      sleep: async () => { sleeps += 1; },
    });
    await publicationEntered;
    shutdown.abort(new Error("shutdown"));
    let settled = false;
    void connected.then(() => { settled = true; });
    await Bun.sleep(0);
    expect(settled).toBeFalse();
    releasePublication();
    expect(await connected).toBeNull();
    expect(sleeps).toBe(0);
  });

  test("stops a tunnel that finishes connecting after shutdown", async () => {
    const shutdown = new AbortController();
    const late = fakeTunnel();
    let finishConnect!: () => void;
    const connectReleased = new Promise<void>((resolve) => { finishConnect = resolve; });
    const connected = connectTunnelWithRetry({
      signal: shutdown.signal,
      connect: async () => {
        await connectReleased;
        return { tunnel: late.tunnel, url: "https://late.example" };
      },
      onUnavailable: () => {},
    });
    shutdown.abort(new Error("shutdown"));
    finishConnect();
    expect(await connected).toBeNull();
    expect(late.stops).toBe(1);
  });

  test("restarts a dead tunnel and publishes the replacement URL", async () => {
    const initial = fakeTunnel();
    const replacement = fakeTunnel();
    const unavailable: string[] = [];
    let resolveReady!: (value: [string, string]) => void;
    const ready = new Promise<[string, string]>((resolve) => { resolveReady = resolve; });
    const supervisor = new TunnelSupervisor({ tunnel: initial.tunnel, url: "https://old.trycloudflare.com" }, {
      restart: async () => ({ tunnel: replacement.tunnel, url: "https://new.trycloudflare.com" }),
      onUnavailable: (message) => { unavailable.push(message); },
      onReady: (url, previous) => { resolveReady([url, previous]); },
      sleep: async () => {},
    });
    supervisor.start();
    initial.exit(1);
    expect(await ready).toEqual(["https://new.trycloudflare.com", "https://old.trycloudflare.com"]);
    expect(unavailable[0]).toContain("code 1");
    await supervisor.stop();
    expect(replacement.stops).toBe(1);
  });

  test("restarts a tunnel whose process stays alive after its public URL dies", async () => {
    const initial = fakeTunnel();
    const replacement = fakeTunnel();
    const unavailable: string[] = [];
    let resolveReady!: (value: [string, string]) => void;
    const ready = new Promise<[string, string]>((resolve) => { resolveReady = resolve; });
    const supervisor = new TunnelSupervisor({ tunnel: initial.tunnel, url: "https://dead.trycloudflare.com" }, {
      restart: async () => ({ tunnel: replacement.tunnel, url: "https://new.trycloudflare.com" }),
      check: async (url) => {
        if (url.includes("dead")) throw new Error("hostname no longer resolves");
      },
      checkIntervalMs: 0,
      onUnavailable: (message) => { unavailable.push(message); },
      onReady: (url, previous) => { resolveReady([url, previous]); },
      sleep: async () => {},
    });
    supervisor.start();
    expect(await ready).toEqual(["https://new.trycloudflare.com", "https://dead.trycloudflare.com"]);
    expect(initial.stops).toBe(1);
    expect(unavailable[0]).toContain("became unreachable: hostname no longer resolves");
    await supervisor.stop();
    expect(replacement.stops).toBe(1);
  });

  test("keeps the restored tunnel when lifecycle observers fail", async () => {
    const initial = fakeTunnel();
    const replacement = fakeTunnel();
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
    const supervisor = new TunnelSupervisor({ tunnel: initial.tunnel, url: "https://stable.example" }, {
      restart: async () => ({ tunnel: replacement.tunnel, url: "https://stable.example" }),
      onUnavailable: () => { throw new Error("heartbeat unavailable"); },
      onReady: () => { resolveReady(); throw new Error("heartbeat ready"); },
      sleep: async () => {},
    });
    supervisor.start();
    initial.exit(1);
    await ready;
    await supervisor.stop();
    expect(replacement.stops).toBe(1);
  });

  test("retries readiness publication for a live replacement tunnel", async () => {
    const initial = fakeTunnel();
    const replacement = fakeTunnel();
    const unavailable: string[] = [];
    let publications = 0;
    let published!: () => void;
    const ready = new Promise<void>((resolve) => { published = resolve; });
    const supervisor = new TunnelSupervisor({ tunnel: initial.tunnel, url: "https://old.example" }, {
      restart: async () => ({ tunnel: replacement.tunnel, url: "https://new.example" }),
      onUnavailable: (message) => { unavailable.push(message); },
      onReady: () => {
        publications += 1;
        if (publications === 1) throw new Error("runtime write failed");
        published();
      },
      sleep: async () => {},
    });
    supervisor.start();
    initial.exit(1);
    await ready;
    expect(publications).toBe(2);
    expect(unavailable.some((message) => message.includes("readiness publication failed"))).toBeTrue();
    expect(replacement.stops).toBe(0);
    await supervisor.stop();
  });

  test("quiesces recovery publications without dropping the live tunnel", async () => {
    const initial = fakeTunnel();
    const replacement = fakeTunnel();
    let enterPublication!: () => void;
    const publicationEntered = new Promise<void>((resolve) => { enterPublication = resolve; });
    let releasePublication!: () => void;
    const publicationReleased = new Promise<void>((resolve) => { releasePublication = resolve; });
    const supervisor = new TunnelSupervisor({ tunnel: initial.tunnel, url: "https://old.example" }, {
      restart: async () => ({ tunnel: replacement.tunnel, url: "https://new.example" }),
      onUnavailable: () => {},
      onReady: async () => {
        enterPublication();
        await publicationReleased;
      },
      sleep: async () => {},
    });
    supervisor.start();
    initial.exit(1);
    await publicationEntered;

    let quiesced = false;
    const quiesce = supervisor.quiesce().then(() => { quiesced = true; });
    await Bun.sleep(0);
    expect(quiesced).toBeFalse();
    expect(replacement.stops).toBe(0);

    releasePublication();
    await quiesce;
    expect(replacement.stops).toBe(0);
    await supervisor.stop();
    expect(replacement.stops).toBe(1);
  });

  test("aborts a pending restart during shutdown", async () => {
    const initial = fakeTunnel();
    let restartSignal: AbortSignal | null = null;
    let enteredRestart!: () => void;
    const entered = new Promise<void>((resolve) => { enteredRestart = resolve; });
    const supervisor = new TunnelSupervisor({ tunnel: initial.tunnel, url: "https://stable.example" }, {
      restart: async (signal) => {
        restartSignal = signal;
        enteredRestart();
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        throw new Error("unreachable");
      },
      onUnavailable: () => {},
      onReady: () => {},
      sleep: async () => {},
    });
    supervisor.start();
    initial.exit(1);
    await entered;
    await Promise.race([
      supervisor.stop(),
      Bun.sleep(100).then(() => { throw new Error("supervisor stop timed out"); }),
    ]);
    expect((restartSignal as AbortSignal | null)?.aborted).toBeTrue();
  });
});

function fakeTunnel(): { tunnel: RunningTunnel; exit: (code: number) => void; get stops(): number } {
  let resolveExit!: (code: number) => void;
  let stops = 0;
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
  return {
    tunnel: {
      exited,
      async stop() {
        stops += 1;
        resolveExit(0);
      },
    },
    exit: resolveExit,
    get stops() { return stops; },
  };
}
