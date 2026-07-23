import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock, atomicWrite, mutateHelperState, withFileLock } from "../extension/src/storage.ts";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))));

describe("Cursor helper storage", () => {
  test("writes private state atomically without temporary leftovers", async () => {
    const directory = await fixture();
    const file = join(directory, "state.json");
    await atomicWrite(file, "{\"ready\":true}\n");
    expect(await readFile(file, "utf8")).toBe("{\"ready\":true}\n");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(directory)).toEqual(["state.json"]);
  });

  test("serializes complete cross-process repair transactions", async () => {
    const directory = await fixture();
    const lock = join(directory, "repair.lock");
    let active = 0;
    let maximumActive = 0;
    let useOpenAIKey = false;
    let toggles = 0;
    await Promise.all(Array.from({ length: 8 }, () => withFileLock(lock, async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await Bun.sleep(2);
      if (!useOpenAIKey) {
        useOpenAIKey = true;
        toggles += 1;
      }
      active -= 1;
    })));
    expect(maximumActive).toBe(1);
    expect(useOpenAIKey).toBeTrue();
    expect(toggles).toBe(1);
  });

  test("preserves every client across concurrent helper-state mutations", async () => {
    const directory = await fixture();
    const file = join(directory, "windows.json");
    const lock = join(directory, "windows.lock");
    await Promise.all(Array.from({ length: 12 }, (_, index) => mutateHelperState(file, lock, (state) => {
      state.clients[`window-${index}`] = { lastSeenAt: index };
      return state;
    })));
    const state = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(state.clients)).toHaveLength(12);
  });

  test("reclaims a stale lock and removes it on release", async () => {
    const directory = await fixture();
    const lock = join(directory, "repair.lock");
    await mkdir(lock);
    await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: 99_999_999, token: "stale" }));
    const release = await acquireFileLock(lock);
    await release();
    expect(await stat(lock).then(() => true).catch(() => false)).toBeFalse();
  });
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ccl-extension-storage-"));
  directories.push(directory);
  return directory;
}
