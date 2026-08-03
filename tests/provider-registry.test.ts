import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAuth } from "../src/auth/codex-auth.ts";
import { AppError } from "../src/errors.ts";
import type { PublishedModel } from "../src/models.ts";
import { parseProvidersConfig } from "../src/provider-config.ts";
import { ProviderRegistry } from "../src/provider-registry.ts";

const temporaryPaths: string[] = [];
const id = (digit: number) => `00000000-0000-4000-8000-${String(digit).padStart(12, "0")}`;

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const codexModel: PublishedModel = {
  slug: "gpt-5.6-sol",
  publicId: "ccl-gpt-5.6-sol",
  displayName: "GPT",
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: ["medium", "max"],
  useResponsesLite: false,
  supportsParallelToolCalls: true,
  supportsPriority: true,
  supportsWebSearch: true,
  inputModalities: ["text", "image"],
  supportsImageDetailOriginal: true,
  supportsReasoningSummary: true,
  supportVerbosity: true,
  defaultVerbosity: "low",
};

describe("provider registry", () => {
  test("routes exact aliases/defaults without crossing providers and publishes only ready public aliases", async () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "responses-a",
      providers: [
        {
          id: id(1), name: "A", type: "openai_responses", baseUrl: "https://a.example/v1",
          credentials: [{ id: id(11), label: "A", source: "project_keychain" }],
          models: [{
            alias: "responses-a",
            upstreamModel: "same-upstream",
            capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, source: "live_probe", verifiedAt: "2026-08-03" },
            cursorMaxMode: true,
          }],
        },
        {
          id: id(2), name: "B", type: "openai_responses", baseUrl: "https://b.example/v1",
          credentials: [{ id: id(12), label: "B", source: "project_keychain" }],
          models: [{ alias: "responses-b", upstreamModel: "same-upstream" }],
        },
        {
          id: id(3), name: "Broken", type: "openai_chat_completions", baseUrl: "https://chat.example/v1",
          credentials: [{ id: id(13), label: "Missing", source: "project_keychain" }],
          models: [{ alias: "broken-chat", upstreamModel: "chat-model" }],
        },
      ],
    });
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async (providerId) => providerId === id(3) ? null : `key-${providerId}`,
    });
    expect(registry.resolve(undefined).providerId).toBe(id(1));
    expect(registry.resolve(undefined)).toMatchObject({
      capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 64_000 },
      cursorMaxMode: true,
    });
    expect(registry.resolve("responses-b").providerId).toBe(id(2));
    expect(() => registry.resolve(" responses-b ")).toThrow("Model name is not valid");
    expect(registry.resolve("responses-a").runtime.state).not.toBe(registry.resolve("responses-b").runtime.state);
    expect(() => registry.resolve("same-upstream")).toThrow("Model name is not valid");
    expect(() => registry.resolve("broken-chat")).toThrow("Provider Broken is unavailable");
    expect((registry.modelsResponse().data as Array<{ id: string }>).map((model) => model.id)).toEqual(["responses-a", "responses-b"]);
    expect((registry.modelsResponse().data as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "responses-a",
      context_window: 1_000_000,
      max_output_tokens: 64_000,
    });
  });

  test("accepts fixed migration aliases without publishing them and resolves exact aliases before -extra", async () => {
    const root = await mkdtemp(join(tmpdir(), "ccl-registry-"));
    temporaryPaths.push(root);
    const authPath = join(root, "auth.json");
    await writeFile(authPath, JSON.stringify({ tokens: { access_token: "token", account_id: "account" } }), { mode: 0o600 });
    await chmod(authPath, 0o600);
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "ccl-gpt-5.6-sol-max",
      providers: [{
        id: id(1), name: "Codex", type: "codex_subscription", codexHome: "/unused",
        experimental: { nativeWebSearch: false },
        models: [
          { alias: "ccl-gpt-5.6-sol-max", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" },
          { alias: "literal-extra", upstreamModel: "gpt-5.6-sol" },
        ],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      createCodexAuth: () => new CodexAuth({ path: authPath }),
      loadCodexModels: async () => [codexModel],
      createCodexUpstream: () => ({ start: async () => new Response() }),
    });
    expect(registry.resolve("gpt-5.6-sol").alias).toBe("ccl-gpt-5.6-sol-max");
    expect(registry.resolve("ccl-gpt-5.6-sol-max-extra").priority).toBe(true);
    expect(registry.resolve("literal-extra").priority).toBe(false);
    expect((registry.modelsResponse().data as Array<{ id: string }>).map((model) => model.id)).toEqual([
      "ccl-gpt-5.6-sol-max", "literal-extra",
    ]);
  });

  test("keeps a known alias bound to an unready provider instead of failing over", async () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "ready",
      providers: [
        {
          id: id(1), name: "Ready", type: "openai_responses", baseUrl: "https://ready.example/v1",
          credentials: [{ id: id(11), label: "Ready", source: "project_keychain" }],
          models: [{ alias: "ready", upstreamModel: "same" }],
        },
        {
          id: id(2), name: "Unavailable", type: "openai_responses", baseUrl: "https://bad.example/v1",
          credentials: [{ id: id(12), label: "Missing", source: "project_keychain" }],
          models: [{ alias: "unavailable", upstreamModel: "same" }],
        },
      ],
    });
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async (providerId) => providerId === id(1) ? "key" : null,
    });
    expect(() => registry.resolve("unavailable")).toThrow("Provider Unavailable is unavailable");
    expect(registry.resolve(undefined).providerId).toBe(id(1));
  });

  test("isolates provider construction and credential-read failures", async () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "ready",
      providers: [
        {
          id: id(1), name: "Keychain failure", type: "openai_responses", baseUrl: "https://read-failure.example/v1",
          credentials: [{ id: id(11), label: "Broken", source: "project_keychain" }],
          models: [{ alias: "read-failure", upstreamModel: "gpt-read" }],
        },
        {
          id: id(2), name: "Constructor failure", type: "openai_responses", baseUrl: "https://constructor-failure.example/v1",
          credentials: [{ id: id(12), label: "Broken", source: "project_keychain" }],
          models: [{ alias: "constructor-failure", upstreamModel: "gpt-constructor" }],
        },
        {
          id: id(3), name: "Ready", type: "openai_responses", baseUrl: "https://ready.example/v1",
          credentials: [
            { id: id(13), label: "Present", source: "project_keychain" },
            { id: id(14), label: "Missing", source: "project_keychain" },
          ],
          models: [{ alias: "ready", upstreamModel: "gpt-ready" }],
        },
      ],
    });
    const warnings: string[] = [];
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async (providerId, credentialId) => {
        if (providerId === id(1)) throw new Error("simulated Keychain read failure");
        return credentialId === id(14) ? null : "key";
      },
      createResponsesUpstream: (baseUrl, pool) => {
        if (baseUrl.includes("constructor-failure")) throw new Error("simulated client construction failure");
        return { start: async () => new Response(), pool } as never;
      },
      onWarning: (message) => warnings.push(message),
    });

    expect(registry.resolve("ready").providerId).toBe(id(3));
    expect(() => registry.resolve("read-failure")).toThrow("simulated Keychain read failure");
    expect(() => registry.resolve("constructor-failure")).toThrow("simulated client construction failure");
    expect((registry.modelsResponse().data as Array<{ id: string }>).map((model) => model.id)).toEqual(["ready"]);
    expect(registry.summaries().map(({ ready, availableCredentials, totalCredentials }) => ({ ready, availableCredentials, totalCredentials }))).toEqual([
      { ready: false, availableCredentials: 0, totalCredentials: 1 },
      { ready: false, availableCredentials: 0, totalCredentials: 1 },
      { ready: true, availableCredentials: 1, totalCredentials: 2 },
    ]);
    expect(warnings).toHaveLength(2);
  });

  test("keeps a provider ready when one configured credential cannot be read", async () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "ready",
      providers: [{
        id: id(1), name: "Partially readable", type: "openai_responses", baseUrl: "https://ready.example/v1",
        credentials: [
          { id: id(11), label: "Unreadable", source: "project_keychain" },
          { id: id(12), label: "Ready", source: "project_keychain" },
        ],
        models: [{ alias: "ready", upstreamModel: "gpt-ready" }],
      }],
    });
    const warnings: string[] = [];
    const registry = await ProviderRegistry.create(config, {
      readProjectCredential: async (_providerId, credentialId) => {
        if (credentialId === id(11)) throw new Error("simulated unreadable credential");
        return "key";
      },
      onWarning: (message) => warnings.push(message),
    });

    expect(registry.resolve("ready").runtime.readiness()).toEqual({
      ready: true,
      reasonCode: null,
      reason: null,
      available: 1,
      total: 2,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Unreadable");
    expect(warnings[0]).toContain("simulated unreadable credential");
  });

  test("constructs each Codex provider from its own auth and model-cache paths", async () => {
    const authPaths: string[] = [];
    const modelPaths: string[] = [];
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "personal",
      providers: [
        {
          id: id(1), name: "Personal", type: "codex_subscription", codexHome: "/profiles/personal",
          experimental: { nativeWebSearch: false },
          models: [{ alias: "personal", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
        },
        {
          id: id(2), name: "Work", type: "codex_subscription", codexHome: "/profiles/work",
          experimental: { nativeWebSearch: false },
          models: [{ alias: "work", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
        },
      ],
    });
    const registry = await ProviderRegistry.create(config, {
      createCodexAuth: (path) => {
        authPaths.push(path);
        return { snapshot: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }) } as CodexAuth;
      },
      loadCodexModels: async (path) => { modelPaths.push(path); return [codexModel]; },
      createCodexUpstream: () => ({ start: async () => new Response("ok") }),
    });
    expect(authPaths).toEqual(["/profiles/personal/auth.json", "/profiles/work/auth.json"]);
    expect(modelPaths).toEqual(["/profiles/personal/models_cache.json", "/profiles/work/models_cache.json"]);
    expect(registry.readyCount()).toBe(2);
    registry.close();
  });

  test("revalidates Codex auth and model metadata and recovers only after rejected credentials change", async () => {
    let accessToken: string | null = null;
    let availableModels: PublishedModel[] = [codexModel];
    let upstreamError: AppError | null = null;
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "codex",
      providers: [{
        id: id(1), name: "Codex", type: "codex_subscription", codexHome: "/unused",
        experimental: { nativeWebSearch: false },
        models: [{ alias: "codex", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      createCodexAuth: () => ({
        snapshot: async () => {
          if (!accessToken) throw new AppError("Codex auth is missing", 401, "authentication_error");
          return { accessToken, accountId: "account", expiresAt: null };
        },
      }) as CodexAuth,
      loadCodexModels: async () => availableModels,
      createCodexUpstream: () => ({
        start: async () => {
          if (upstreamError) throw upstreamError;
          return new Response("ok");
        },
      }),
    });
    expect(registry.readyCount()).toBe(0);

    accessToken = "token-a";
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(1);
    const runtime = registry.resolve("codex").runtime;
    accessToken = "token-b";
    upstreamError = new AppError("revoked", 401, "authentication_error");
    await expect(runtime.codexUpstream!.start({} as never)).rejects.toThrow("revoked");
    expect(registry.readyCount()).toBe(0);
    expect((registry.modelsResponse().data as unknown[])).toHaveLength(0);

    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(0);
    accessToken = "token-c";
    upstreamError = null;
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(1);

    runtime.observeFailure(new AppError("temporary refresh failure", 503, "authentication_error", null, null, true));
    expect(registry.readyCount()).toBe(1);
    availableModels = [];
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(0);
    availableModels = [codexModel];
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(1);
  });

  test("pins the first readable token after an auth rejection whose token capture failed", async () => {
    let accessToken = "token-a";
    let snapshotFails = false;
    const rejection = new AppError("revoked", 401, "authentication_error");
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "codex",
      providers: [{
        id: id(1), name: "Codex", type: "codex_subscription", codexHome: "/unused",
        experimental: { nativeWebSearch: false },
        models: [{ alias: "codex", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      createCodexAuth: () => ({
        snapshot: async () => {
          if (snapshotFails) throw new Error("auth file temporarily unreadable");
          return { accessToken, accountId: "account", expiresAt: null };
        },
      }) as CodexAuth,
      loadCodexModels: async () => [codexModel],
      createCodexUpstream: () => ({ start: async () => { throw rejection; } }),
    });
    const runtime = registry.resolve("codex").runtime;

    accessToken = "token-b";
    snapshotFails = true;
    await expect(runtime.codexUpstream!.start({} as never)).rejects.toThrow("revoked");
    runtime.observeFailure(rejection);
    snapshotFails = false;
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(0);

    accessToken = "token-c";
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(1);
  });

  test("captures the request token before exposing a streamed Codex response", async () => {
    let accessToken = "token-a";
    let snapshots = 0;
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
    const rejection = new AppError("revoked", 401, "authentication_error");
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "codex",
      providers: [{
        id: id(1), name: "Codex", type: "codex_subscription", codexHome: "/unused",
        experimental: { nativeWebSearch: false },
        models: [{ alias: "codex", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
      }],
    });
    const registry = await ProviderRegistry.create(config, {
      createCodexAuth: () => ({
        snapshot: async () => {
          snapshots += 1;
          if (snapshots === 2) await captureGate;
          return { accessToken, accountId: "account", expiresAt: null };
        },
      }) as CodexAuth,
      loadCodexModels: async () => [codexModel],
      createCodexUpstream: () => ({ start: async () => new Response("stream") }),
    });
    const runtime = registry.resolve("codex").runtime;
    accessToken = "token-b";
    let settled = false;
    const pending = runtime.codexUpstream!.start({} as never).finally(() => { settled = true; });
    await Bun.sleep(0);
    expect(settled).toBeFalse();
    releaseCapture();
    await pending;

    runtime.observeFailure(rejection);
    expect(registry.readyCount()).toBe(0);
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(0);
    accessToken = "token-c";
    await registry.refreshReadiness();
    expect(registry.readyCount()).toBe(1);
  });
});
