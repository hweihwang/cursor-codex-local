import { describe, expect, test } from "bun:test";
import { deleteProjectCredentialsTransactionally, projectCredentialReferences, stopDirectProcess } from "../src/commands.ts";
import { parseProvidersConfig } from "../src/provider-config.ts";

describe("direct process lifecycle", () => {
  test("waits for a direct process to exit after SIGTERM", async () => {
    let alive = true;
    const signals: Array<NodeJS.Signals | 0> = [];
    await stopDirectProcess(42, {
      kill: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGTERM") alive = false;
      },
      isAlive: () => alive,
      sleep: async () => {},
    });
    expect(signals).toEqual(["SIGTERM"]);
  });

  test("escalates a direct process to SIGKILL and verifies exit", async () => {
    let alive = true;
    const signals: Array<NodeJS.Signals | 0> = [];
    await stopDirectProcess(42, {
      timeoutMs: 0,
      verificationTimeoutMs: 0,
      kill: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGKILL") alive = false;
      },
      isAlive: () => alive,
      sleep: async () => {},
    });
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("fails when a direct process remains alive after SIGKILL", async () => {
    await expect(stopDirectProcess(42, {
      timeoutMs: 0,
      verificationTimeoutMs: 0,
      kill: () => {},
      isAlive: () => true,
      sleep: async () => {},
    })).rejects.toThrow("did not stop after SIGKILL");
  });
});

describe("uninstall credential ownership", () => {
  test("selects only project-owned API credentials", () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "codex",
      providers: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          name: "Codex",
          type: "codex_subscription",
          codexHome: "/tmp/codex",
          experimental: { nativeWebSearch: false },
          models: [{ alias: "codex", upstreamModel: "gpt" }],
        },
        {
          id: "00000000-0000-4000-8000-000000000002",
          name: "API",
          type: "openai_chat_completions",
          baseUrl: "https://example.test/v1",
          credentials: [
            { id: "00000000-0000-4000-8000-000000000003", label: "Owned", source: "project_keychain" },
            { id: "00000000-0000-4000-8000-000000000004", label: "Legacy", source: "legacy_clinepass", slot: 1 },
          ],
          models: [{ alias: "chat", upstreamModel: "vendor" }],
        },
      ],
    });
    expect(projectCredentialReferences(config)).toEqual([{
      providerId: "00000000-0000-4000-8000-000000000002",
      credentialId: "00000000-0000-4000-8000-000000000003",
    }]);
  });

  test("restores every referenced secret when a later credential deletion fails", async () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "chat",
      providers: [{
        id: "00000000-0000-4000-8000-000000000002",
        name: "API",
        type: "openai_chat_completions",
        baseUrl: "https://example.test/v1",
        credentials: [
          { id: "00000000-0000-4000-8000-000000000003", label: "First", source: "project_keychain" },
          { id: "00000000-0000-4000-8000-000000000004", label: "Second", source: "project_keychain" },
        ],
        models: [{ alias: "chat", upstreamModel: "vendor" }],
      }],
    });
    const values = new Map([
      ["00000000-0000-4000-8000-000000000002:00000000-0000-4000-8000-000000000003", "first-secret"],
      ["00000000-0000-4000-8000-000000000002:00000000-0000-4000-8000-000000000004", "second-secret"],
    ]);
    let deletes = 0;
    let committed = false;
    const store = {
      get: async (providerId: string, credentialId: string) => values.get(`${providerId}:${credentialId}`) ?? null,
      set: async (providerId: string, credentialId: string, secret: string) => { values.set(`${providerId}:${credentialId}`, secret); },
      delete: async (providerId: string, credentialId: string) => {
        deletes += 1;
        if (deletes === 2) throw new Error("second delete failed");
        return values.delete(`${providerId}:${credentialId}`);
      },
    };
    await expect(deleteProjectCredentialsTransactionally(config, store, async () => { committed = true; }))
      .rejects.toThrow("second delete failed");
    expect(committed).toBeFalse();
    expect([...values.values()].sort()).toEqual(["first-secret", "second-secret"]);
  });

  test("restores credentials when committing config removal fails", async () => {
    const config = parseProvidersConfig({
      schemaVersion: 1,
      defaultModel: "responses",
      providers: [{
        id: "00000000-0000-4000-8000-000000000005",
        name: "API",
        type: "openai_responses",
        baseUrl: "https://example.test/v1",
        credentials: [{ id: "00000000-0000-4000-8000-000000000006", label: "Owned", source: "project_keychain" }],
        models: [{ alias: "responses", upstreamModel: "vendor" }],
      }],
    });
    const key = "00000000-0000-4000-8000-000000000005:00000000-0000-4000-8000-000000000006";
    const values = new Map([[key, "secret"]]);
    const store = {
      get: async (providerId: string, credentialId: string) => values.get(`${providerId}:${credentialId}`) ?? null,
      set: async (providerId: string, credentialId: string, secret: string) => { values.set(`${providerId}:${credentialId}`, secret); },
      delete: async (providerId: string, credentialId: string) => values.delete(`${providerId}:${credentialId}`),
    };
    await expect(deleteProjectCredentialsTransactionally(config, store, async () => { throw new Error("config remove failed"); }))
      .rejects.toThrow("config remove failed");
    expect(values.get(key)).toBe("secret");
  });
});
