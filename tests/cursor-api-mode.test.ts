import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileCursorApiMode } from "../src/cursor-api-mode.ts";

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

async function createFixture(enabled: boolean): Promise<{
  db: string;
  helperState: string;
  mode: string;
  options: { stateDbPath: string; helperStatePath: string; modePath: string };
}> {
  directory = await mkdtemp(join(tmpdir(), "cursor-codex-local-api-mode-"));
  const db = join(directory, "state.vscdb");
  const helperState = join(directory, "helper-windows.json");
  const mode = join(directory, "mode");
  const value = JSON.stringify({
    useOpenAIKey: enabled,
    openAIBaseUrl: "https://cursor-codex.example/v1",
    unrelatedSecret: "must-stay",
  }).replaceAll("'", "''");
  sql(db, `CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);
INSERT INTO ItemTable(key, value) VALUES (
  'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser',
  '${value}'
);`);
  await writeFile(mode, "local\n");
  return {
    db,
    helperState,
    mode,
    options: { stateDbPath: db, helperStatePath: helperState, modePath: mode },
  };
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

function sql(path: string, query: string): string {
  const result = Bun.spawnSync(["/usr/bin/sqlite3", path, query]);
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}
