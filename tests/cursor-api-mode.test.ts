import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyCursorConfigurationIfIdle,
  applyCursorConfiguration,
  inspectCursorConfiguration,
  reconcileCursorApiMode,
  synchronizeCursorConfiguration,
} from "../src/cursor-api-mode.ts";
import type { ProvidersConfig } from "../src/provider-config.ts";
import type { RuntimeState } from "../src/types.ts";

let directory: string | null = null;

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = null;
});

describe("standalone Cursor API-mode fallback", () => {
  test("updates only useOpenAIKey when no desktop helper is alive", async () => {
    const fixture = await createFixture(false);
    expect(await reconcileCursorApiMode("https://cursor-codex.example/v1", fixture.options)).toBe("enabled");
    expect(readState(fixture.db)).toEqual({
      useOpenAIKey: 1,
      openAIBaseUrl: "https://cursor-codex.example/v1",
      unrelatedSecret: "must-stay",
    });

    expect(await reconcileCursorApiMode("https://other.example/v1", fixture.options)).toBe("disabled");
    expect(readState(fixture.db).useOpenAIKey).toBe(0);
  });

  test("defers to a live helper and ignores stale helper records", async () => {
    const now = 1_700_000_000_000;
    const fixture = await createFixture(false);
    await writeFile(fixture.helperState, JSON.stringify({
      schemaVersion: 1,
      clients: { live: { lastSeenAt: now } },
    }));
    expect(await reconcileCursorApiMode("https://cursor-codex.example/v1", {
      ...fixture.options,
      now: () => now,
    })).toBe("helper-active");
    expect(readState(fixture.db).useOpenAIKey).toBe(0);

    await writeFile(fixture.helperState, JSON.stringify({
      schemaVersion: 1,
      clients: { stale: { lastSeenAt: now - 60_000 } },
    }));
    expect(await reconcileCursorApiMode("https://cursor-codex.example/v1", {
      ...fixture.options,
      now: () => now,
    })).toBe("enabled");
  });

  test("honors built-in mode and rejects a symlinked Cursor database", async () => {
    const fixture = await createFixture(true);
    await writeFile(fixture.mode, "builtins\n");
    expect(await reconcileCursorApiMode("https://cursor-codex.example/v1", fixture.options)).toBe("disabled");
    expect(readState(fixture.db).useOpenAIKey).toBe(0);

    const linked = join(directory!, "linked.vscdb");
    await symlink(fixture.db, linked);
    await writeFile(fixture.mode, "local\n");
    expect(await reconcileCursorApiMode("https://cursor-codex.example/v1", {
      ...fixture.options,
      stateDbPath: linked,
    })).toBe("unavailable");
    expect(readState(fixture.db).useOpenAIKey).toBe(0);
  });
});

describe("Cursor configuration synchronization", () => {
  test("automatically applies a ready local configuration only while bridge requests are idle", async () => {
    const fixture = await createFixture(false);
    const target = configurationTarget();
    const common = {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
      isCursorRunning: async () => false,
    };
    expect(await applyCursorConfigurationIfIdle(target.config, target.runtime, {
      ...common,
      localMode: false,
      inFlightRequests: 0,
    })).toBe("builtins");
    expect(await applyCursorConfigurationIfIdle(target.config, target.runtime, {
      ...common,
      localMode: true,
      inFlightRequests: 1,
    })).toBe("busy");
    expect(readFullState(fixture.db).openAIBaseUrl).toBe("https://cursor-codex.example/v1");
    expect(await applyCursorConfigurationIfIdle(target.config, target.runtime, {
      ...common,
      localMode: true,
      inFlightRequests: 0,
    })).toBe("applied");
    expect(await applyCursorConfigurationIfIdle(target.config, target.runtime, {
      ...common,
      localMode: true,
      inFlightRequests: 0,
    })).toBe("unchanged");
  });

  test("surgically saves the tunnel, aliases, and default model and is idempotent", async () => {
    const fixture = await createFixture(false, {
      useOpenAIKey: false,
      openAIBaseUrl: "https://old.example/v1",
      unrelatedSecret: "must-stay",
      aiSettings: {
        unrelatedSetting: { enabled: true },
        userAddedModels: ["unrelated-model", "bridge-extra"],
        modelOverrideEnabled: ["unrelated-enabled", "bridge-extra"],
        modelOverrideDisabled: ["unrelated-disabled", "bridge-default"],
        modelLastUsedAt: { "bridge-extra": "2020-01-01T00:00:00.000Z" },
        modelConfig: {
          unrelatedModelSetting: "must-stay",
          composer: {
            modelName: "old-model",
            selectedModels: [{ modelId: "old-model", parameters: [{ id: "old", value: "value" }] }],
            unrelatedComposerSetting: 42,
          },
        },
      },
    });
    const target = configurationTarget();

    const before = await inspectCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    });
    expect(before).toMatchObject({
      available: true,
      synchronized: false,
      expectedBaseUrl: "https://new.trycloudflare.com/v1",
      configuredBaseUrl: "https://old.example/v1",
      missingModels: ["bridge-default"],
      defaultSelected: false,
    });

    const saved = await synchronizeCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    });
    expect(saved).toMatchObject({
      available: true,
      synchronized: true,
      changed: true,
      reloadRequired: true,
      configuredBaseUrl: "https://new.trycloudflare.com/v1",
      useOpenAIKey: true,
      missingModels: [],
      defaultModel: "bridge-default",
      defaultSelected: true,
    });
    expect(readFullState(fixture.db)).toEqual({
      useOpenAIKey: true,
      openAIBaseUrl: "https://new.trycloudflare.com/v1",
      unrelatedSecret: "must-stay",
      aiSettings: {
        unrelatedSetting: { enabled: true },
        userAddedModels: ["unrelated-model", "bridge-extra", "bridge-default"],
        modelOverrideEnabled: ["unrelated-enabled", "bridge-extra", "bridge-default"],
        modelOverrideDisabled: ["unrelated-disabled"],
        modelLastUsedAt: {
          "bridge-extra": "2020-01-01T00:00:00.000Z",
          "bridge-default": "2023-11-14T22:13:20.000Z",
        },
        modelConfig: {
          unrelatedModelSetting: "must-stay",
          composer: {
            modelName: "bridge-default",
            maxMode: false,
            selectedModels: [{ modelId: "bridge-default", parameters: [] }],
            unrelatedComposerSetting: 42,
          },
        },
      },
    });

    sql(fixture.db, `UPDATE ItemTable SET value = json_set(
      value,
      '$.aiSettings.modelLastUsedAt.builtin-newer',
      '2024-01-01T00:00:00.000Z'
    );`);
    expect(await inspectCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      now: target.now,
    })).toMatchObject({ synchronized: true, defaultSelected: true });
    expect(await synchronizeCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    })).toMatchObject({ synchronized: true, changed: false, reloadRequired: false });
  });

  test("repairs missing nested Cursor model state without replacing top-level siblings", async () => {
    const fixture = await createFixture(false, {
      useOpenAIKey: false,
      openAIBaseUrl: null,
      unrelatedSecret: "must-stay",
      aiSettings: "malformed-legacy-value",
    });
    const target = configurationTarget();
    await synchronizeCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    });
    const state = readFullState(fixture.db) as Record<string, any>;
    expect(state.unrelatedSecret).toBe("must-stay");
    expect(state.aiSettings.userAddedModels).toEqual(["bridge-default", "bridge-extra"]);
    expect(state.aiSettings.modelOverrideEnabled).toEqual(["bridge-default", "bridge-extra"]);
    expect(state.aiSettings.modelOverrideDisabled).toEqual([]);
    expect(state.aiSettings.modelLastUsedAt).toEqual({ "bridge-default": "2023-11-14T22:13:20.000Z" });
    expect(state.aiSettings.modelConfig.composer).toEqual({
      modelName: "bridge-default",
      maxMode: false,
      selectedModels: [{ modelId: "bridge-default", parameters: [] }],
    });
  });

  test("repairs Cursor's persisted empty Agent draft so a new task uses the configured default", async () => {
    const fixture = await createFixture(false, {
      useOpenAIKey: false,
      openAIBaseUrl: "https://old.example/v1",
      aiSettings: {
        userAddedModels: ["bridge-default", "bridge-extra"],
        modelOverrideEnabled: ["bridge-default", "bridge-extra"],
        modelOverrideDisabled: [],
        modelLastUsedAt: { "bridge-default": "2023-11-14T22:13:20.000Z" },
        modelConfig: {
          composer: {
            modelName: "bridge-default",
            selectedModels: [{ modelId: "bridge-default", parameters: [] }],
            maxMode: false,
          },
        },
      },
    }, {
      composerId: "empty-state-draft",
      isDraft: true,
      unrelatedDraftSetting: { mustStay: true },
      modelConfig: {
        modelName: "bridge-extra",
        selectedModels: [{ modelId: "bridge-extra", parameters: [{ id: "old", value: "value" }] }],
        maxMode: true,
        unrelatedModelSetting: 42,
      },
    });
    const target = configurationTarget();
    expect(await inspectCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      now: target.now,
    })).toMatchObject({ synchronized: false, defaultSelected: false });

    await synchronizeCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    });
    expect(readEmptyDraft(fixture.db)).toEqual({
      composerId: "empty-state-draft",
      isDraft: true,
      unrelatedDraftSetting: { mustStay: true },
      modelConfig: {
        modelName: "bridge-default",
        selectedModels: [{ modelId: "bridge-default", parameters: [] }],
        maxMode: false,
        unrelatedModelSetting: 42,
      },
    });
    expect(await inspectCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      now: target.now,
    })).toMatchObject({ synchronized: true, defaultSelected: true });
  });

  test("synchronizes Cursor Max Mode from the verified default model capability", async () => {
    const fixture = await createFixture(false, {
      useOpenAIKey: false,
      openAIBaseUrl: "https://old.example/v1",
      aiSettings: {
        userAddedModels: [],
        modelConfig: { composer: { modelName: "old", selectedModels: [{ modelId: "old", parameters: [] }], maxMode: false } },
      },
    });
    const target = configurationTarget();
    target.config.providers[0]!.models[0] = {
      alias: "bridge-default",
      upstreamModel: "upstream-default",
      capabilities: { contextWindowTokens: 1_000_000, source: "live_probe", verifiedAt: "2026-08-03" },
      cursorMaxMode: true,
    };
    const saved = await synchronizeCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    });
    expect(saved).toMatchObject({ configuredMaxMode: true, expectedMaxMode: true, synchronized: true });
    expect((readFullState(fixture.db) as any).aiSettings.modelConfig.composer.maxMode).toBeTrue();
  });

  test("rejects stale runtimes, missing tunnels, and symlinked state databases", async () => {
    const fixture = await createFixture(false);
    const target = configurationTarget();
    const stale = { ...target.runtime, lastSeenAt: target.now - 60_000 };
    expect(await inspectCursorConfiguration(target.config, stale, {
      stateDbPath: fixture.db,
      now: target.now,
    })).toMatchObject({ available: false, synchronized: false });
    await expect(synchronizeCursorConfiguration(target.config, stale, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    })).rejects.toMatchObject({ status: 409 });
    await expect(synchronizeCursorConfiguration(target.config, { ...target.runtime, tunnelUrl: null }, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
    })).rejects.toThrow("no active Cloudflare tunnel");

    const linked = join(directory!, "linked-sync.vscdb");
    await symlink(fixture.db, linked);
    await expect(synchronizeCursorConfiguration(target.config, target.runtime, {
      stateDbPath: linked,
      lockPath: fixture.options.lockPath,
      now: target.now,
    })).rejects.toMatchObject({ status: 409 });
    expect(readFullState(fixture.db).unrelatedSecret).toBe("must-stay");
  });

  test("quits Cursor before saving and reopens it afterward", async () => {
    const fixture = await createFixture(false);
    const target = configurationTarget();
    const actions: string[] = [];
    let runningChecks = 0;
    const result = await applyCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
      isCursorRunning: async () => {
        actions.push("running");
        runningChecks += 1;
        return runningChecks < 3;
      },
      requestCursorQuit: async () => { actions.push("quit"); },
      openCursor: async () => { actions.push("open"); },
      sleep: async () => { actions.push("wait"); },
    });
    expect(actions).toEqual(["running", "quit", "running", "wait", "running", "open"]);
    expect(result).toMatchObject({
      synchronized: true,
      changed: true,
      reloadRequired: false,
      cursorRestarted: true,
    });
  });

  test("refreshes a changing tunnel target after Cursor quits", async () => {
    const fixture = await createFixture(false);
    const target = configurationTarget();
    let running = true;
    let refreshed = false;
    const currentRuntime = {
      ...target.runtime,
      tunnelUrl: "https://recovered.trycloudflare.com",
      lastSeenAt: target.now,
    };
    const result = await applyCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
      isCursorRunning: async () => running,
      requestCursorQuit: async () => { running = false; },
      openCursor: async () => {},
      refreshRuntime: async () => {
        refreshed = true;
        return currentRuntime;
      },
    });
    expect(refreshed).toBeTrue();
    expect(result.configuredBaseUrl).toBe("https://recovered.trycloudflare.com/v1");
    expect(readFullState(fixture.db).openAIBaseUrl).toBe("https://recovered.trycloudflare.com/v1");
  });

  test("fails before changing the database if Cursor cannot quit", async () => {
    const fixture = await createFixture(false);
    const before = readFullState(fixture.db);
    const target = configurationTarget();
    let opened = false;
    await expect(applyCursorConfiguration(target.config, target.runtime, {
      stateDbPath: fixture.db,
      lockPath: fixture.options.lockPath,
      now: target.now,
      isCursorRunning: async () => true,
      requestCursorQuit: async () => {},
      openCursor: async () => { opened = true; },
      exitTimeoutMs: 0,
    })).rejects.toMatchObject({ status: 409 });
    expect(readFullState(fixture.db)).toEqual(before);
    expect(opened).toBeFalse();
  });

  test("reopens Cursor if database synchronization fails after quit", async () => {
    const fixture = await createFixture(false);
    const linked = join(directory!, "linked-apply.vscdb");
    await symlink(fixture.db, linked);
    const target = configurationTarget();
    let running = true;
    let opened = false;
    await expect(applyCursorConfiguration(target.config, target.runtime, {
      stateDbPath: linked,
      lockPath: fixture.options.lockPath,
      now: target.now,
      isCursorRunning: async () => running,
      requestCursorQuit: async () => { running = false; },
      openCursor: async () => { opened = true; },
    })).rejects.toMatchObject({ status: 409 });
    expect(opened).toBeTrue();
  });
});

async function createFixture(
  enabled: boolean,
  initial?: Record<string, unknown>,
  emptyDraft?: Record<string, unknown>,
): Promise<{
  db: string;
  helperState: string;
  mode: string;
  options: { stateDbPath: string; helperStatePath: string; modePath: string; lockPath: string };
}> {
  directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-api-mode-"));
  const db = join(directory, "state.vscdb");
  const helperState = join(directory, "helper-windows.json");
  const mode = join(directory, "mode");
  const lockPath = join(directory, "cursor-api-mode.lock");
  const value = JSON.stringify(initial ?? {
    useOpenAIKey: enabled,
    openAIBaseUrl: "https://cursor-codex.example/v1",
    unrelatedSecret: "must-stay",
  }).replaceAll("'", "''");
  const draftSql = emptyDraft === undefined ? "" : `
INSERT INTO cursorDiskKV(key, value) VALUES (
  'composerData:empty-state-draft',
  '${JSON.stringify(emptyDraft).replaceAll("'", "''")}'
);`;
  sql(db, `CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
INSERT INTO ItemTable(key, value) VALUES (
  'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser',
  '${value}'
);${draftSql}`);
  await writeFile(mode, "local\n");
  return {
    db,
    helperState,
    mode,
    options: { stateDbPath: db, helperStatePath: helperState, modePath: mode, lockPath },
  };
}

function configurationTarget(): { config: ProvidersConfig; runtime: RuntimeState; now: number } {
  const now = 1_700_000_000_000;
  const config: ProvidersConfig = {
    schemaVersion: 1,
    defaultModel: "bridge-default",
    providers: [{
      id: "provider-one",
      name: "Provider One",
      type: "openai_responses",
      baseUrl: "https://api.example.com/v1",
      credentials: [{ id: "credential-one", label: "Primary", source: "project_keychain" }],
      models: [
        { alias: "bridge-default", upstreamModel: "upstream-default" },
        { alias: "bridge-extra", upstreamModel: "upstream-extra" },
      ],
    }],
  };
  const runtime = {
    schemaVersion: 1,
    buildId: "test-build",
    pid: 123,
    port: 4567,
    startedAt: now - 1_000,
    lastSeenAt: now,
    status: "ready",
    tunnelUrl: "https://new.trycloudflare.com",
    customApiMode: true,
    lastError: null,
    rateLimit: null,
    telemetry: {},
    inFlightRequests: 0,
    defaultModel: "bridge-default",
    providers: [{
      id: "provider-one",
      name: "Provider One",
      type: "openai_responses",
      ready: true,
      reasonCode: null,
      reason: null,
      availableCredentials: 1,
      totalCredentials: 1,
      aliases: ["bridge-default", "bridge-extra"],
    }],
  } as unknown as RuntimeState;
  return { config, runtime, now };
}

function readState(path: string): {
  useOpenAIKey: number;
  openAIBaseUrl: string;
  unrelatedSecret: string;
} {
  return JSON.parse(sql(path, `SELECT json_object(
    'useOpenAIKey', json_extract(value, '$.useOpenAIKey'),
    'openAIBaseUrl', json_extract(value, '$.openAIBaseUrl'),
    'unrelatedSecret', json_extract(value, '$.unrelatedSecret')
  ) FROM ItemTable;`)) as {
    useOpenAIKey: number;
    openAIBaseUrl: string;
    unrelatedSecret: string;
  };
}

function readFullState(path: string): Record<string, any> {
  return JSON.parse(sql(path, "SELECT value FROM ItemTable;")) as Record<string, any>;
}

function readEmptyDraft(path: string): Record<string, any> | null {
  const value = sql(path, "SELECT value FROM cursorDiskKV WHERE key = 'composerData:empty-state-draft';");
  return value ? JSON.parse(value) as Record<string, any> : null;
}

function sql(path: string, query: string): string {
  const result = Bun.spawnSync(["/usr/bin/sqlite3", path, query]);
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}
