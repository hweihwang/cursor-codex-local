import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProviderConfigStore,
  migrateLegacyConfig,
  parseProvidersConfig,
  resolveProvider,
} from "../src/provider-config.ts";

const temporaryPaths: string[] = [];
const id = (digit: number) => `00000000-0000-4000-8000-${String(digit).padStart(12, "0")}`;

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("provider config", () => {
  test("strictly validates and normalizes all three provider types", () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "codex-max",
      providers: [
        {
          id: id(1), name: "Personal Codex", type: "codex_subscription", codexHome: "/tmp/codex",
          experimental: { nativeWebSearch: false },
          models: [{ alias: "codex-max", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
        },
        {
          id: id(2), name: "Responses", type: "openai_responses", baseUrl: "https://api.openai.com/v1/",
          credentials: [{ id: id(3), label: "Primary", source: "project_keychain" }],
          models: [{ alias: "responses-model", upstreamModel: "gpt-test" }],
        },
        {
          id: id(4), name: "Chat", type: "openai_chat_completions", baseUrl: "http://[::1]:8080/v1/",
          credentials: [{ id: id(5), label: "Legacy", source: "legacy_clinepass", slot: 1 }],
          models: [{
            alias: "chat/model",
            upstreamModel: "vendor/model",
            chatCompatibility: "kimi_preserved_thinking",
            capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, source: "live_probe", verifiedAt: "2026-08-03" },
            cursorMaxMode: true,
          }],
        },
      ],
    });
    expect(config.providers[1]!.type === "openai_responses" && config.providers[1]!.baseUrl).toBe("https://api.openai.com/v1");
    expect(config.providers[2]!.type === "openai_chat_completions" && config.providers[2]!.baseUrl).toBe("http://[::1]:8080/v1");
    expect(config.providers[2]!.models[0]).toMatchObject({
      capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, source: "live_probe", verifiedAt: "2026-08-03" },
      cursorMaxMode: true,
    });
  });

  test("strictly validates model capability evidence and Cursor Max Mode", () => {
    const model = (overrides: Record<string, unknown>) => ({
      alias: "model",
      upstreamModel: "gpt-test",
      capabilities: { contextWindowTokens: 1_000_000, source: "live_probe", verifiedAt: "2026-08-03" },
      ...overrides,
    });
    const config = (candidate: Record<string, unknown>) => ({
      schemaVersion: 1,
      defaultModel: "model",
      providers: [{
        id: id(1), name: "Responses", type: "openai_responses", baseUrl: "https://api.openai.com/v1",
        credentials: [{ id: id(2), label: "Primary", source: "project_keychain" }],
        models: [candidate],
      }],
    });
    expect(parseProvidersConfig(config(model({ cursorMaxMode: true }))).providers[0]!.models[0]!.cursorMaxMode).toBeTrue();
    expect(() => parseProvidersConfig(config(model({ capabilities: { contextWindowTokens: 200_000, source: "live_probe", verifiedAt: "2026-08-03" }, cursorMaxMode: true })))).toThrow("above 200000");
    expect(() => parseProvidersConfig(config(model({ capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 1_000_001, source: "live_probe", verifiedAt: "2026-08-03" } })))).toThrow("must not exceed");
    expect(() => parseProvidersConfig(config(model({ capabilities: { contextWindowTokens: 1_000_000, source: "guess", verifiedAt: "2026-08-03" } })))).toThrow("source is invalid");
    expect(() => parseProvidersConfig(config(model({ capabilities: { contextWindowTokens: 1_000_000, source: "live_probe", verifiedAt: "2026-02-30" } })))).toThrow("real calendar date");
  });

  test("rejects unknown fields and invalid identifiers, names, aliases, URLs, and credential counts", () => {
    const base = {
      schemaVersion: 1,
      defaultModel: "model",
      providers: [{
        id: id(1), name: "Responses", type: "openai_responses", baseUrl: "https://api.openai.com/v1",
        credentials: [{ id: id(2), label: "Primary", source: "project_keychain" }],
        models: [{ alias: "model", upstreamModel: "gpt-test" }],
      }],
    };
    expect(() => parseProvidersConfig({ ...base, typo: true })).toThrow("unknown field");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], id: "bad" }] })).toThrow("must be a UUID");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], name: "bad\nname" }] })).toThrow("control-character-free");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], name: "bad\u0085name" }] })).toThrow("control-character-free");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], name: "bad\u2028name" }] })).toThrow("control-character-free");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], models: [{ alias: "UPPER", upstreamModel: "gpt" }] }] })).toThrow("alias is invalid");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], baseUrl: "http://example.com/v1" }] })).toThrow("HTTPS");
    expect(() => parseProvidersConfig({ ...base, providers: [{
      ...base.providers[0], credentials: Array.from({ length: 9 }, (_, index) => ({ id: id(index + 10), label: `${index}`, source: "project_keychain" })),
    }] })).toThrow("at most 8");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], credentials: [] }] })).toThrow("1 to 8");
    expect(() => parseProvidersConfig({ ...base, providers: [{ ...base.providers[0], models: [] }] })).toThrow("1 to 128");
  });

  test("enforces global case-insensitive names, aliases, and default invariants", () => {
    const provider = (providerId: string, name: string, alias: string) => ({
      id: providerId, name, type: "codex_subscription", codexHome: "/tmp/codex",
      experimental: { nativeWebSearch: false }, models: [{ alias, upstreamModel: "gpt" }],
    });
    expect(() => parseProvidersConfig({ schemaVersion: 1, defaultModel: "one", providers: [
      provider(id(1), "Same", "one"), provider(id(2), "same", "two"),
    ] })).toThrow("duplicate provider name");
    expect(() => parseProvidersConfig({ schemaVersion: 1, defaultModel: "one", providers: [
      provider(id(1), "One", "one"), provider(id(2), "Two", "one"),
    ] })).toThrow("duplicate model alias");
    expect(() => parseProvidersConfig({ schemaVersion: 1, defaultModel: null, providers: [provider(id(1), "One", "one")] })).toThrow("may be null");
    expect(() => parseProvidersConfig({ schemaVersion: 1, defaultModel: "missing", providers: [] })).toThrow("configured alias");
  });

  test("writes private config atomically", async () => {
    const root = await mkdtemp(join(tmpdir(), "ccl-config-"));
    temporaryPaths.push(root);
    const path = join(root, "nested", "config.json");
    const store = new ProviderConfigStore(path);
    await store.write({ schemaVersion: 1, defaultModel: null, providers: [] });
    expect((await stat(join(root, "nested"))).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ schemaVersion: 1, defaultModel: null, providers: [] });
  });

  test("migrates Codex and the full legacy ClinePass pool once", async () => {
    const migrated = await migrateLegacyConfig({
      codexHome: "/tmp/codex",
      codexAvailable: async () => true,
      legacyCodexModel: "ccl/gpt-5.6-sol",
      legacyCodexEffort: "max",
      readLegacyClinePassCredential: async (slot) => slot === 1 || slot === 3 ? `secret-${slot}` : null,
    });
    expect(migrated.providers.map((provider) => provider.type)).toEqual(["codex_subscription", "openai_chat_completions"]);
    expect(migrated.defaultModel).toBe("ccl-gpt-5.6-sol-max");
    const codex = migrated.providers[0]!;
    expect(codex.type === "codex_subscription" && codex.experimental.nativeWebSearch).toBe(false);
    expect(codex.type === "codex_subscription" ? codex.models[0] : null).toMatchObject({ upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" });
    const cline = migrated.providers[1]!;
    expect(cline.type === "openai_chat_completions" && cline.credentials.map((credential) => credential.source === "legacy_clinepass" ? credential.slot : 0)).toEqual([1, 3]);

    const root = await mkdtemp(join(tmpdir(), "ccl-migration-"));
    temporaryPaths.push(root);
    const store = new ProviderConfigStore(join(root, "config.json"));
    await store.write(migrated);
    const reread = await store.readOrMigrate({ codexAvailable: async () => false, readLegacyClinePassCredential: async () => "new" });
    expect(reread).toEqual(migrated);
  });

  test("resolves only exact provider UUIDs or exact case-sensitive names", () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "one",
      providers: [{
        id: id(1), name: "Work", type: "codex_subscription", codexHome: "/tmp/codex",
        experimental: { nativeWebSearch: false }, models: [{ alias: "one", upstreamModel: "gpt" }],
      }],
    });
    expect(resolveProvider(config, "Work").id).toBe(id(1));
    expect(resolveProvider(config, id(1)).name).toBe("Work");
    expect(() => resolveProvider(config, "work")).toThrow("provider not found");
  });
});
