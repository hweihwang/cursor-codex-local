import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserLaunchCommand, startLocalApp } from "../src/local-app.ts";
import { ProviderConfigStore } from "../src/provider-config.ts";
import { ProviderControls, type CredentialStore } from "../src/provider-controls.ts";
import type { RuntimeState } from "../src/types.ts";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

class Credentials implements CredentialStore {
  values = new Map<string, string>();
  async get(providerId: string, credentialId: string) { return this.values.get(`${providerId}:${credentialId}`) ?? null; }
  async set(providerId: string, credentialId: string, secret: string) { this.values.set(`${providerId}:${credentialId}`, secret); }
  async delete(providerId: string, credentialId: string) { return this.values.delete(`${providerId}:${credentialId}`); }
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "ccl-app-"));
  temporaryPaths.push(root);
  const credentials = new Credentials();
  let restarts = 0;
  let runtime: RuntimeState | null = null;
  const runtimeActions: string[] = [];
  let restartGate: Promise<void> | null = null;
  let cursorApplies = 0;
  let cursorAvailable = true;
  const controls = new ProviderControls({
    store: new ProviderConfigStore(join(root, "config.json")),
    credentialStore: credentials,
    migration: { codexAvailable: async () => false },
    restart: async () => { restarts += 1; return "restarted"; },
    readRuntime: async () => runtime,
    lockPath: join(root, "lock"),
    validateCodexProvider: async (provider) => provider.models.length,
    fetchImpl: (async () => Response.json({ data: [{ id: "discovered" }] })) as unknown as typeof fetch,
  });
  const app = await startLocalApp({
    controls,
    openBrowser: false,
    readRuntime: async () => runtime,
    runtimeActions: {
      restartProxy: async () => { runtimeActions.push("restart"); await restartGate; return "restarted"; },
      copyProxyKey: async () => { runtimeActions.push("copy"); },
      rotateProxyKey: async () => { runtimeActions.push("rotate"); return "restarted"; },
      revokeProxyKey: async () => { runtimeActions.push("revoke"); return true; },
    },
    cursorActions: {
      inspect: async () => ({
        available: cursorAvailable,
        synchronized: cursorAvailable && cursorApplies > 0,
        reason: cursorAvailable
          ? cursorApplies > 0 ? null : "Cursor settings do not match the active bridge"
          : "The bridge runtime is not ready for the current provider configuration",
        expectedBaseUrl: "https://bridge.trycloudflare.com/v1",
        configuredBaseUrl: cursorApplies > 0 ? "https://bridge.trycloudflare.com/v1" : "https://old.example/v1",
        useOpenAIKey: cursorApplies > 0,
        missingModels: cursorApplies > 0 ? [] : ["bridge-model"],
        defaultModel: "bridge-model",
        defaultSelected: cursorApplies > 0,
        configuredMaxMode: false,
        expectedMaxMode: false,
      }),
      apply: async () => {
        const changed = cursorApplies === 0;
        cursorApplies += 1;
        return {
          available: true,
          synchronized: true,
          reason: null,
          expectedBaseUrl: "https://bridge.trycloudflare.com/v1",
          configuredBaseUrl: "https://bridge.trycloudflare.com/v1",
          useOpenAIKey: true,
          missingModels: [],
          defaultModel: "bridge-model",
          defaultSelected: true,
          configuredMaxMode: false,
          expectedMaxMode: false,
          changed,
          reloadRequired: changed,
          cursorRestarted: true,
        };
      },
    },
  });
  return {
    app,
    credentials,
    restarts: () => restarts,
    runtimeActions,
    cursorApplies: () => cursorApplies,
    setCursorAvailable: (value: boolean) => { cursorAvailable = value; },
    setRuntime: (value: RuntimeState | null) => { runtime = value; },
    setRestartGate: (value: Promise<void> | null) => { restartGate = value; },
  };
}

function headers(options: { origin?: string; host?: string } = {}): HeadersInit {
  return {
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.host === undefined ? {} : { host: options.host }),
    "content-type": "application/json",
  };
}

describe("transient localhost app", () => {
  test("serves reloadable no-store HTML with restrictive browser security", async () => {
    const { app } = await harness();
    try {
      const response = await fetch(`${app.origin}/`);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(html).not.toContain("location.hash");
      expect(html).not.toContain("history.replaceState");
      expect(html).not.toContain("Authorization");
      expect(html).not.toContain("localStorage");
      expect(html).not.toContain("sessionStorage");
      expect(html).toContain("const form=event.currentTarget");
      expect(html).toContain("const focusError=");
      expect(html).toContain("focusError(form,error.message)");
      expect(html).toContain("Recent activity");
      expect(html).toContain("Latest technical error");
      expect(html).toContain("Bridge status");
      expect(html).toContain("Public connection interrupted");
      expect(html).toContain("The bridge is retrying automatically; no configuration was lost.");
      expect(html).toContain("Restart bridge");
      expect(html).toContain("Bridge &amp; Cursor");
      expect(html).toContain("data-view=\"status\"");
      expect(html).toContain("data-view=\"providers\"");
      expect(html).toContain("data-view=\"bridge\"");
      expect(html).not.toContain("Cursor built-ins");
      expect(html).not.toContain("Use local bridge");
      expect(html).not.toContain("api('/api/mode'");
      expect(html).toContain("data-action=\"refresh\"");
      expect(html).not.toContain("Terminal commands");
      expect(html).toContain("setInterval");
      expect(html).toContain("recentResponses");
      expect(html).toContain("Provider cost");
      expect(html).toContain("Terminal requests");
      expect(html).not.toContain("runNumber");
      expect(html).not.toContain("branchNumber");
      expect(html).not.toContain("requestNumber");
      expect(html).toContain("body.replacementDefault");
      expect(html).toContain("Fixed reasoning effort");
      expect(html).toContain("/api/credential/remove");
      expect(html).toContain("/api/model/remove");
      expect(html).toContain("/api/model/edit");
      expect(html).toContain("Context window tokens");
      expect(html).toContain("Request Cursor Max Mode");
      expect(html).toContain("<details>");
      expect(html).not.toContain("Capability source");
      expect(html).not.toContain("Verified date");
      expect(html).not.toContain(">Credential ID<");
      expect(html).toContain("/api/default/set");
      expect(html).toContain("Paste the proxy key into Cursor");
      expect(html).toContain("Cursor Settings, Models, OpenAI API key");
      expect(html).toContain("const routeKey=response=>response.observedAt");
      expect(html).toContain("navigator.clipboard.writeText");
      expect(html).toContain("data-form-error");
      expect(html).toContain("Public connection");
      expect(html).toContain("Default route");
      expect(html).toContain("if(polling||!live||");
      expect(html).not.toContain("dataset.activity");
      const script = html.match(/<script[^>]*>([\s\S]*)<\/script>/)?.[1];
      expect(script).toBeDefined();
      expect(() => new Function(script!)).not.toThrow();
      const focusStart = script!.indexOf("const focusError=") + "const focusError=".length;
      const focusEnd = script!.indexOf("const selectView=", focusStart);
      const focusExpression = script!.slice(focusStart, focusEnd).trim().replace(/;$/, "");
      const focusError = new Function(`return ${focusExpression}`)() as (
        form: { querySelectorAll: () => unknown[] },
        message: string,
      ) => void;
      let focused = "";
      const controls = ["provider", "baseUrl"].map((name) => ({
        name,
        disabled: false,
        focus: () => { focused = name; },
      }));
      focusError({ querySelectorAll: () => controls }, "config.providers[0].baseUrl must use HTTPS");
      expect(focused).toBe("baseUrl");
      const second = await fetch(`${app.origin}/`);
      expect(second.headers.get("content-security-policy")).not.toBe(response.headers.get("content-security-policy"));
      const snapshot = await (await fetch(`${app.origin}/api/snapshot`)).json() as any;
      expect(snapshot.cursor).toMatchObject({
        available: true,
        synchronized: false,
        configuredBaseUrl: "https://old.example/v1",
      });
      expect(snapshot.defaults.codexHome.endsWith("/.codex")).toBeTrue();
      expect(snapshot.commands).toBeUndefined();
      expect(JSON.stringify(snapshot)).not.toContain("must-stay");
      expect((await fetch(`${app.origin}/api/snapshot`)).status).toBe(200);
    } finally {
      await app.stop();
    }
  });

  test("fails closed on Host, Origin, preflight, method, and route errors", async () => {
    const { app } = await harness();
    try {
      expect((await fetch(`${app.origin}/api/snapshot`, { headers: headers() })).status).toBe(200);
      const firstInvalidHost = await fetch(`${app.origin}/api/snapshot`, { headers: headers({ host: "localhost:1" }) });
      const secondInvalidHost = await fetch(`${app.origin}/api/snapshot`, { headers: headers({ host: "localhost:1" }) });
      expect(firstInvalidHost.status).toBe(403);
      expect(secondInvalidHost.status).toBe(403);
      expect(secondInvalidHost.headers.get("content-security-policy")).not.toBe(firstInvalidHost.headers.get("content-security-policy"));
      expect((await fetch(`${app.origin}/api/provider/test`, {
        method: "POST", headers: headers({ origin: "http://evil.example" }), body: JSON.stringify({ provider: "none" }),
      })).status).toBe(403);
      expect((await fetch(`${app.origin}/api/provider/test`, {
        method: "POST", headers: headers(), body: JSON.stringify({ provider: "none" }),
      })).status).toBe(403);
      expect((await fetch(`${app.origin}/api/snapshot`, { method: "OPTIONS", headers: headers() })).status).toBe(403);
      expect((await fetch(`${app.origin}/api/snapshot`, { method: "POST", headers: headers({ origin: app.origin }), body: "{}" })).status).toBe(405);
      expect((await fetch(`${app.origin}/api/unknown`, { headers: headers() })).status).toBe(404);
    } finally {
      await app.stop();
    }
  });

  test("uses shared controls while keeping credentials out of responses and survives daemon restarts", async () => {
    const { app, restarts } = await harness();
    try {
      const added = await fetch(`${app.origin}/api/provider/add`, {
        method: "POST",
        headers: headers({ origin: app.origin }),
        body: JSON.stringify({
          name: "Work", type: "openai_responses", baseUrl: "https://api.openai.com/v1",
          credentialLabel: "Primary", credentialSecret: "provider-secret",
          alias: "work-model", upstreamModel: "gpt-test",
        }),
      });
      expect(added.status).toBe(200);
      expect(await added.text()).not.toContain("provider-secret");
      expect(restarts()).toBe(1);
      const snapshot = await fetch(`${app.origin}/api/snapshot`, { headers: headers() });
      const text = await snapshot.text();
      expect(snapshot.status).toBe(200);
      expect(text).toContain("work-model");
      expect(text).not.toContain("provider-secret");
    } finally {
      await app.stop();
    }
  });

  test("runs the full provider, credential, model, default, test, and removal sequence through shared controls", async () => {
    const { app, restarts } = await harness();
    const post = async (path: string, body: Record<string, unknown>) => {
      const response = await fetch(`${app.origin}${path}`, {
        method: "POST",
        headers: headers({ origin: app.origin }),
        body: JSON.stringify(body),
      });
      const value = await response.json() as Record<string, any>;
      expect(response.status).toBe(200);
      expect(JSON.stringify(value)).not.toContain("secret-one");
      expect(JSON.stringify(value)).not.toContain("secret-two");
      return value;
    };
    try {
      const added = await post("/api/provider/add", {
        name: "Work", type: "openai_responses", baseUrl: "https://api.example.com/v1",
        credentialLabel: "Primary", credentialSecret: "secret-one",
        alias: "work-one", upstreamModel: "gpt-one",
      });
      const providerId = added.provider.id as string;
      const firstCredentialId = added.provider.credentials[0].id as string;
      await post("/api/provider/edit", {
        provider: providerId,
        input: { name: "Work Renamed", baseUrl: "https://api.renamed.example/v1" },
      });
      const tested = await post("/api/provider/test", { provider: "Work Renamed" });
      expect(tested).toMatchObject({ ok: true, discoveredModels: 1, limitation: false });
      await post("/api/credential/set", {
        provider: providerId, label: "Secondary", secret: "secret-two",
      });
      await post("/api/model/add", {
        provider: providerId, input: { alias: "work-two", upstreamModel: "gpt-two" },
      });
      await post("/api/model/edit", {
        alias: "work-two",
        input: {
          capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 64_000 },
          cursorMaxMode: true,
        },
      });
      const configured = await (await fetch(`${app.origin}/api/snapshot`, { headers: headers() })).json() as any;
      expect(configured.config.providers[0].models[1]).toMatchObject({
        alias: "work-two",
        capabilities: {
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 64_000,
          source: "operator_override",
          verifiedAt: new Date().toISOString().slice(0, 10),
        },
        cursorMaxMode: true,
      });
      await post("/api/default/set", { alias: "work-two" });
      await post("/api/model/remove", { alias: "work-one" });
      await post("/api/credential/remove", { provider: providerId, credentialId: firstCredentialId });
      await post("/api/provider/remove", { provider: providerId });
      const snapshot = await (await fetch(`${app.origin}/api/snapshot`, { headers: headers() })).json() as any;
      expect(snapshot.config).toEqual({ schemaVersion: 1, defaultModel: null, providers: [] });
      expect(restarts()).toBe(9);
    } finally {
      await app.stop();
    }
  });

  test("omits stale daemon snapshots", async () => {
    const { app, setRuntime } = await harness();
    try {
      setRuntime({
        schemaVersion: 1,
        buildId: "stale-build-marker",
        pid: 123,
        port: 3210,
        startedAt: Date.now() - 120_000,
        lastSeenAt: Date.now() - 60_000,
        status: "ready",
        tunnelUrl: null,
        lastError: null,
        rateLimit: null,
        telemetry: {},
      } as unknown as RuntimeState);
      const response = await fetch(`${app.origin}/api/snapshot`, { headers: headers() });
      const text = await response.text();
      expect(response.status).toBe(200);
      expect(JSON.parse(text).runtime).toBeNull();
      expect(text).not.toContain("stale-build-marker");
    } finally {
      await app.stop();
    }
  });

  test("rejects unknown and cross-provider operation fields before mutation", async () => {
    const { app, restarts, runtimeActions } = await harness();
    try {
      const cases: Array<[string, Record<string, unknown>, string]> = [
        ["/api/provider/test", { provider: "none", typo: true }, "unknown field: typo"],
        ["/api/provider/edit", { provider: "none", input: { name: "New", typo: true } }, "unknown field: typo"],
        ["/api/model/add", { provider: "none", input: { alias: "one", upstreamModel: "gpt", typo: true } }, "unknown field: typo"],
        ["/api/model/add", {
          provider: "none",
          input: {
            alias: "one",
            upstreamModel: "gpt",
            capabilities: { contextWindowTokens: 100_000, source: "live_probe", verifiedAt: "2026-08-03" },
          },
        }, "unknown field: source"],
        ["/api/provider/add", {
          name: "Work", type: "openai_responses", baseUrl: "https://api.openai.com/v1",
          credentialLabel: "Primary", credentialSecret: "secret", alias: "work", upstreamModel: "gpt",
          chatCompatibility: "kimi_preserved_thinking",
        }, "unknown field: chatCompatibility"],
        ["/api/key/copy", { extra: true }, "unknown field: extra"],
        ["/api/cursor/apply", { extra: true }, "unknown field: extra"],
        ["/api/bridge/restart", { extra: true }, "unknown field: extra"],
      ];
      for (const [path, body, message] of cases) {
        const response = await fetch(`${app.origin}${path}`, {
          method: "POST",
          headers: headers({ origin: app.origin }),
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(400);
        expect((await response.json() as { error: { message: string } }).error.message).toContain(message);
      }
      expect(restarts()).toBe(0);
      expect(runtimeActions).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  test("bounds JSON depth and body bytes", async () => {
    const { app } = await harness();
    try {
      let deep: unknown = "value";
      for (let index = 0; index < 18; index += 1) deep = { deep };
      const depth = await fetch(`${app.origin}/api/provider/test`, {
        method: "POST", headers: headers({ origin: app.origin }), body: JSON.stringify(deep),
      });
      expect(depth.status).toBe(400);
      const oversized = await fetch(`${app.origin}/api/provider/test`, {
        method: "POST", headers: headers({ origin: app.origin }), body: JSON.stringify({ value: "x".repeat(70 * 1024) }),
      });
      expect(oversized.status).toBe(413);
    } finally {
      await app.stop();
    }
  });

  test("routes Cursor configuration and key operations through shared lifecycle actions", async () => {
    const { app, runtimeActions, cursorApplies } = await harness();
    try {
      const messages: string[] = [];
      for (const [path, body] of [
        ["/api/cursor/apply", {}],
        ["/api/bridge/restart", {}],
        ["/api/key/copy", {}],
        ["/api/key/rotate", {}],
        ["/api/key/revoke", {}],
      ] as const) {
        const response = await fetch(`${app.origin}${path}`, {
          method: "POST",
          headers: headers({ origin: app.origin }),
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(200);
        messages.push((await response.json() as { message: string }).message);
      }
      expect(cursorApplies()).toBe(1);
      expect(runtimeActions).toEqual(["restart", "copy", "rotate", "revoke"]);
      expect(messages).toEqual([
        "Cursor configuration saved and Cursor restarted with the active bridge.",
        "Bridge restart requested",
        "Proxy key copied by the local process",
        "Proxy key rotated. Managed daemon restarted",
        "Proxy key revoked and the managed daemon stopped",
      ]);
    } finally {
      await app.stop();
    }
  });

  test("serializes status reads behind a bridge restart", async () => {
    const { app, runtimeActions, setRestartGate } = await harness();
    let release!: () => void;
    setRestartGate(new Promise<void>((resolve) => { release = resolve; }));
    try {
      const restart = fetch(`${app.origin}/api/bridge/restart`, {
        method: "POST",
        headers: headers({ origin: app.origin }),
        body: "{}",
      });
      while (!runtimeActions.includes("restart")) await Bun.sleep(1);
      let snapshotSettled = false;
      const snapshot = fetch(`${app.origin}/api/snapshot`, { headers: headers() }).then((response) => {
        snapshotSettled = true;
        return response;
      });
      await Bun.sleep(10);
      expect(snapshotSettled).toBeFalse();
      release();
      expect((await restart).status).toBe(200);
      expect((await snapshot).status).toBe(200);
    } finally {
      release();
      await app.stop();
    }
  });

  test("does not apply Cursor configuration when it is unavailable", async () => {
    const { app, runtimeActions, cursorApplies, setCursorAvailable } = await harness();
    setCursorAvailable(false);
    try {
      const response = await fetch(`${app.origin}/api/cursor/apply`, {
        method: "POST",
        headers: headers({ origin: app.origin }),
        body: "{}",
      });
      expect(response.status).toBe(409);
      expect((await response.json() as { error: { message: string } }).error.message).toContain("runtime is not ready");
      expect(cursorApplies()).toBe(0);
      expect(runtimeActions).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  test("constructs browser launch for the reloadable app URL", () => {
    const url = "http://127.0.0.1:1234/";
    const launch = browserLaunchCommand(url);
    expect(launch.command).toEqual(["/usr/bin/osascript", "-"]);
    expect(launch.stdin).toContain(url);
    expect(launch.stdin).not.toContain("#");
  });

  test("stops the localhost server when browser launch fails", async () => {
    let origin = "";
    await expect(startLocalApp({
      browserLauncher: async (url) => {
        origin = new URL(url).origin;
        throw new Error("browser unavailable");
      },
    })).rejects.toThrow("browser unavailable");
    await expect(fetch(`${origin}/`, { signal: AbortSignal.timeout(250) })).rejects.toThrow();
  });
});
