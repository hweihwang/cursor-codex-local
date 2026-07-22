import { describe, expect, test } from "bun:test";
import { cloudflaredArgs, extractQuickTunnelUrl, hasRegisteredTunnelConnection, waitForQuickTunnelBoundary } from "../src/tunnel.ts";

describe("quick tunnel", () => {
  test("ignores ambient Cloudflare configuration", () => {
    expect(cloudflaredArgs(4321)).toEqual([
      "tunnel", "--url", "http://127.0.0.1:4321",
      "--config", "/dev/null",
      "--edge-ip-version", "4",
      "--no-autoupdate",
    ]);
  });

  test("accepts only valid quick-tunnel URLs", () => {
    expect(extractQuickTunnelUrl("INF +https://valid-name.trycloudflare.com ready")).toBe("https://valid-name.trycloudflare.com");
    expect(extractQuickTunnelUrl("https://trycloudflare.com.evil.example")).toBeNull();
    expect(hasRegisteredTunnelConnection("INF Registered tunnel connection connIndex=0")).toBeTrue();
  });

  test("waits for public health and authenticated-route protection", async () => {
    const paths: string[] = [];
    let calls = 0;
    await waitForQuickTunnelBoundary("https://unit.trycloudflare.com", {
      timeoutMs: 100,
      retryMs: 1,
      fetchFn: async (input) => {
        calls += 1;
        if (calls === 1) throw new Error("DNS not ready");
        const path = new URL(String(input)).pathname;
        paths.push(path);
        return new Response(null, { status: path === "/health" ? 200 : 401 });
      },
    });
    expect(paths).toEqual(["/health", "/v1/models"]);
  });

  test("can abandon an unpublished hostname without poisoning later retries", async () => {
    let calls = 0;
    await expect(waitForQuickTunnelBoundary("https://missing.trycloudflare.com", {
      timeoutMs: 1_000,
      failFastOnDnsError: true,
      fetchFn: async () => {
        calls += 1;
        throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
      },
    })).rejects.toThrow("not published to DNS");
    expect(calls).toBe(1);
  });
});
