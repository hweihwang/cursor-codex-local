import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderConfigStore } from "../src/provider-config.ts";
import { ProviderControls, type CredentialStore } from "../src/provider-controls.ts";
import type { RuntimeState } from "../src/types.ts";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

class MemoryCredentials implements CredentialStore {
  readonly values = new Map<string, string>();
  sets = 0;
  deletes = 0;
  failDelete = false;
  failSetSecret: string | null = null;

  async get(providerId: string, credentialId: string): Promise<string | null> {
    return this.values.get(`${providerId}:${credentialId}`) ?? null;
  }

  async set(providerId: string, credentialId: string, secret: string): Promise<void> {
    this.sets += 1;
    if (secret === this.failSetSecret) throw new Error(`set failed for ${secret}`);
    this.values.set(`${providerId}:${credentialId}`, secret);
  }

  async delete(providerId: string, credentialId: string): Promise<boolean> {
    this.deletes += 1;
    if (this.failDelete) throw new Error("delete failed");
    return this.values.delete(`${providerId}:${credentialId}`);
  }
}

async function harness(options: {
  failWrite?: boolean;
  validateCodex?: (models: string[]) => Promise<number>;
  fetchImpl?: typeof fetch;
  readRuntime?: () => Promise<RuntimeState | null>;
  restart?: (attempt: number) => Promise<"restarted" | "stopped" | "not-running">;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "ccl-controls-"));
  temporaryPaths.push(root);
  const realStore = new ProviderConfigStore(join(root, "config.json"));
  let writes = 0;
  let failWrite = options.failWrite ?? false;
  const store = {
    path: realStore.path,
    read: () => realStore.read(),
    readOrMigrate: (migration = {}) => realStore.readOrMigrate(migration),
    async write(value: Parameters<ProviderConfigStore["write"]>[0]) {
      writes += 1;
      if (failWrite) throw new Error("write failed");
      await realStore.write(value);
    },
  } satisfies ProviderConfigStore;
  const credentials = new MemoryCredentials();
  let restarts = 0;
  const controls = new ProviderControls({
    store,
    credentialStore: credentials,
    migration: { codexAvailable: async () => false },
    restart: async () => {
      restarts += 1;
      return options.restart?.(restarts) ?? "restarted";
    },
    readRuntime: options.readRuntime ?? (async () => ({ lastSeenAt: Date.now(), inFlightRequests: 2 } as RuntimeState)),
    lockPath: join(root, "lock"),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    validateCodexProvider: async (provider) => options.validateCodex?.(provider.models.map((model) => model.upstreamModel)) ?? 2,
  });
  return {
    controls,
    credentials,
    realStore,
    writes: () => writes,
    restarts: () => restarts,
    setFailWrite: (value: boolean) => { failWrite = value; },
  };
}

describe("provider controls", () => {
  test("composite API provider creation writes and restarts exactly once", async () => {
    const setup = await harness();
    const result = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    expect(setup.writes()).toBe(1);
    expect(setup.restarts()).toBe(1);
    expect(setup.credentials.sets).toBe(1);
    expect(result.outcome).toEqual({ restart: "restarted", inFlightRequests: 2 });
    expect((await setup.realStore.read())?.defaultModel).toBe("work-gpt");
  });

  test("rejects a no-op provider edit without writing or restarting", async () => {
    const setup = await harness();
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    const writes = setup.writes();
    const restarts = setup.restarts();
    await expect(setup.controls.editProvider(created.provider.id, {})).rejects.toThrow("must change at least one field");
    expect(setup.writes()).toBe(writes);
    expect(setup.restarts()).toBe(restarts);
  });

  test("invalid composite creation stores nothing and does not restart", async () => {
    const setup = await harness();
    await expect(setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "INVALID", upstreamModel: "gpt-test",
    })).rejects.toThrow("alias is invalid");
    expect(setup.writes()).toBe(0);
    expect(setup.restarts()).toBe(0);
    expect(setup.credentials.sets).toBe(0);
  });

  test("failed config write removes only the newly created project credential", async () => {
    const setup = await harness({ failWrite: true });
    await expect(setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    })).rejects.toThrow("write failed");
    expect(setup.credentials.sets).toBe(1);
    expect(setup.credentials.deletes).toBe(1);
    expect(setup.credentials.values.size).toBe(0);
    expect(setup.restarts()).toBe(0);
  });

  test("surfaces a failed Keychain rollback after provider creation", async () => {
    const setup = await harness({ failWrite: true });
    setup.credentials.failDelete = true;
    await expect(setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    })).rejects.toThrow("write failed; Keychain rollback failed: delete failed");
    expect(setup.credentials.values.size).toBe(1);
    expect(setup.restarts()).toBe(0);
  });

  test("model/default mutations enforce replacement in one transaction", async () => {
    const setup = await harness();
    const first = await setup.controls.addProvider({
      name: "Codex", type: "codex_subscription", codexHome: "/tmp/codex",
      alias: "one", upstreamModel: "gpt-one", reasoningEffort: "max",
    });
    await setup.controls.addModel(first.provider.id, { alias: "two", upstreamModel: "gpt-two" });
    await expect(setup.controls.removeModel("one")).rejects.toThrow("replacement default");
    await setup.controls.removeModel("one", "two");
    expect((await setup.realStore.read())?.defaultModel).toBe("two");
  });

  test("edits and clears model capability evidence with one restart per mutation", async () => {
    const setup = await harness();
    await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    await setup.controls.editModel("work-gpt", {
      capabilities: { contextWindowTokens: 1_000_000, source: "live_probe", verifiedAt: "2026-08-03" },
      cursorMaxMode: true,
    });
    expect((await setup.realStore.read())?.providers[0]!.models[0]).toMatchObject({
      capabilities: { contextWindowTokens: 1_000_000, source: "live_probe", verifiedAt: "2026-08-03" },
      cursorMaxMode: true,
    });
    await setup.controls.editModel("work-gpt", { capabilities: null });
    expect((await setup.realStore.read())?.providers[0]!.models[0]).toEqual({ alias: "work-gpt", upstreamModel: "gpt-test", cursorMaxMode: false });
    expect(setup.writes()).toBe(3);
    expect(setup.restarts()).toBe(3);
  });

  test("serializes overlapping controls from the same admin process", async () => {
    let releaseRestart!: () => void;
    const restartBlocked = new Promise<void>((resolve) => { releaseRestart = resolve; });
    let secondRestartStarted!: () => void;
    const secondRestart = new Promise<void>((resolve) => { secondRestartStarted = resolve; });
    const setup = await harness({
      restart: async (attempt) => {
        if (attempt === 2) {
          secondRestartStarted();
          await restartBlocked;
        }
        return "restarted";
      },
    });
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-one", upstreamModel: "gpt-one",
    });
    const addModel = setup.controls.addModel(created.provider.id, { alias: "work-two", upstreamModel: "gpt-two" });
    await secondRestart;
    let defaultSettled = false;
    const setDefault = setup.controls.setDefault("work-two").finally(() => { defaultSettled = true; });
    await Bun.sleep(25);
    expect(defaultSettled).toBeFalse();
    releaseRestart();
    await Promise.all([addModel, setDefault]);
    expect((await setup.realStore.read())?.defaultModel).toBe("work-two");
    expect(setup.restarts()).toBe(3);
  });

  test("does not remove the final model or API credential from a provider", async () => {
    const setup = await harness();
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    if (created.provider.type === "codex_subscription") throw new Error("wrong fixture");
    const writes = setup.writes();
    const restarts = setup.restarts();
    const deletes = setup.credentials.deletes;
    await expect(setup.controls.removeModel("work-gpt")).rejects.toThrow("models must contain 1 to 128");
    await expect(setup.controls.removeCredential(created.provider.id, created.provider.credentials[0]!.id)).rejects.toThrow("credentials must contain 1 to 8");
    expect(setup.writes()).toBe(writes);
    expect(setup.restarts()).toBe(restarts);
    expect(setup.credentials.deletes).toBe(deletes);
  });

  test("external legacy credentials cannot be replaced or removed", async () => {
    const setup = await harness();
    const config = await setup.realStore.readOrMigrate({
      codexAvailable: async () => false,
      readLegacyClinePassCredential: async (slot) => slot === 1 ? "external" : null,
    });
    const provider = config.providers[0]!;
    expect(provider.type).toBe("openai_chat_completions");
    if (provider.type !== "openai_chat_completions") throw new Error("wrong fixture");
    const credential = provider.credentials[0]!;
    await expect(setup.controls.setCredential(provider.id, { credentialId: credential.id, secret: "replacement" })).rejects.toThrow("external legacy");
    await expect(setup.controls.removeCredential(provider.id, credential.id)).rejects.toThrow("external legacy");
    expect(setup.credentials.deletes).toBe(0);
  });

  test("keeps credential references and secrets intact when Keychain deletion fails", async () => {
    const setup = await harness();
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    if (created.provider.type === "codex_subscription") throw new Error("wrong fixture");
    const credential = created.provider.credentials[0]!;
    await setup.controls.setCredential(created.provider.id, { label: "Secondary", secret: "secondary" });
    setup.credentials.failDelete = true;
    await expect(setup.controls.removeCredential(created.provider.id, credential.id)).rejects.toThrow("delete failed");
    const stored = await setup.realStore.read();
    const provider = stored?.providers[0];
    expect(provider?.type).toBe("openai_responses");
    const credentialIds = provider && provider.type !== "codex_subscription" ? provider.credentials.map((item) => item.id) : [];
    expect(credentialIds).toContain(credential.id);
    expect(credentialIds).toHaveLength(2);
    expect(await setup.credentials.get(created.provider.id, credential.id)).toBe("secret");
    expect(setup.restarts()).toBe(2);
  });

  test("validates Codex models before provider or model writes", async () => {
    const setup = await harness({
      validateCodex: async (models) => {
        if (models.includes("missing")) throw new Error("model missing is absent from the Codex model cache");
        return models.length;
      },
    });
    await expect(setup.controls.addProvider({
      name: "Invalid", type: "codex_subscription", codexHome: "/tmp/codex",
      alias: "invalid", upstreamModel: "missing",
    })).rejects.toThrow("absent from the Codex model cache");
    expect(setup.writes()).toBe(0);
    expect(setup.restarts()).toBe(0);

    const valid = await setup.controls.addProvider({
      name: "Codex", type: "codex_subscription", codexHome: "/tmp/codex",
      alias: "valid", upstreamModel: "gpt-valid",
    });
    await expect(setup.controls.addModel(valid.provider.id, {
      alias: "invalid-two", upstreamModel: "missing",
    })).rejects.toThrow("absent from the Codex model cache");
    expect((await setup.realStore.read())?.providers[0]?.models.map((model) => model.alias)).toEqual(["valid"]);
    expect(setup.restarts()).toBe(1);
  });

  test("restores a deleted or replaced secret when the config commit fails", async () => {
    const setup = await harness();
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "original",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    if (created.provider.type === "codex_subscription") throw new Error("wrong fixture");
    const credential = created.provider.credentials[0]!;
    await setup.controls.setCredential(created.provider.id, { label: "Secondary", secret: "secondary" });
    setup.setFailWrite(true);

    await expect(setup.controls.setCredential(created.provider.id, {
      credentialId: credential.id,
      secret: "replacement",
    })).rejects.toThrow("write failed");
    expect(await setup.credentials.get(created.provider.id, credential.id)).toBe("original");

    await expect(setup.controls.removeCredential(created.provider.id, credential.id)).rejects.toThrow("write failed");
    expect(await setup.credentials.get(created.provider.id, credential.id)).toBe("original");
    const provider = (await setup.realStore.read())?.providers[0];
    const credentialIds = provider && provider.type !== "codex_subscription" ? provider.credentials.map((item) => item.id) : [];
    expect(credentialIds).toContain(credential.id);
    expect(credentialIds).toHaveLength(2);
    expect(setup.restarts()).toBe(2);
  });

  test("surfaces failure to restore a replaced credential", async () => {
    const setup = await harness();
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "original",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    if (created.provider.type === "codex_subscription") throw new Error("wrong fixture");
    const credential = created.provider.credentials[0]!;
    setup.setFailWrite(true);
    setup.credentials.failSetSecret = "original";
    await expect(setup.controls.setCredential(created.provider.id, {
      credentialId: credential.id,
      secret: "replacement",
    })).rejects.toThrow("write failed; Keychain rollback failed: set failed for original");
    expect(await setup.credentials.get(created.provider.id, credential.id)).toBe("replacement");
  });

  test("tests every available API credential with bounded authenticated /models discovery", async () => {
    const calls: Array<{ method: string | undefined; authorization: string | null }> = [];
    const setup = await harness({
      fetchImpl: (async (_input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({ method: init?.method, authorization: headers.get("authorization") });
        return headers.get("authorization") === "Bearer stale"
          ? Response.json({ error: { message: "expired" } }, { status: 401 })
          : Response.json({ data: [{ id: "one" }, { id: "two" }] });
      }) as typeof fetch,
    });
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Stale", credentialSecret: "stale",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    await setup.controls.setCredential(created.provider.id, { label: "Fresh", secret: "fresh" });
    const result = await setup.controls.testProvider(created.provider.id);
    expect(result).toEqual({
      ok: true,
      message: "Authenticated /models discovery succeeded",
      discoveredModels: 2,
      limitation: false,
    });
    expect(calls).toEqual([
      { method: "GET", authorization: "Bearer stale" },
      { method: "GET", authorization: "Bearer fresh" },
    ]);
  });

  test("rejects a successful /models response without the required data array", async () => {
    const setup = await harness({
      fetchImpl: (async () => Response.json({ object: "list" })) as unknown as typeof fetch,
    });
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    const result = await setup.controls.testProvider(created.provider.id);
    expect(result).toEqual({
      ok: false,
      message: "provider test failed: authenticated /models JSON must contain a data array",
      discoveredModels: null,
      limitation: false,
    });
  });

  test("does not report an in-flight count from stale runtime state", async () => {
    const setup = await harness({
      readRuntime: async () => ({ lastSeenAt: 0, inFlightRequests: 7 } as RuntimeState),
    });
    const result = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    expect(result.outcome.inFlightRequests).toBe(0);
  });

  test("bounds successful provider-test response bodies", async () => {
    let cancelled = false;
    const setup = await harness({
      fetchImpl: (async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("x".repeat(4 * 1024 * 1024 + 1)));
        },
        cancel() {
          cancelled = true;
        },
      }))) as unknown as typeof fetch,
    });
    const created = await setup.controls.addProvider({
      name: "Work", type: "openai_responses", credentialLabel: "Primary", credentialSecret: "secret",
      alias: "work-gpt", upstreamModel: "gpt-test",
    });
    const result = await setup.controls.testProvider(created.provider.id);
    expect(result.ok).toBeFalse();
    expect(result.message).toContain("body exceeds 4194304 bytes");
    expect(cancelled).toBeTrue();
  });
});
