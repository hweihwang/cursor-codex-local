import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireProcessLock } from "../src/process-lock.ts";

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));

describe("process lock", () => {
  test("rejects a live owner and can be acquired after release", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccl-lock-"));
    dirs.push(dir);
    const path = join(dir, "run.lock");
    const release = await acquireProcessLock(path);
    await expect(acquireProcessLock(path)).rejects.toThrow("another cursor-codex-local process is running");
    await release();
    const releaseAgain = await acquireProcessLock(path);
    await releaseAgain();
  });

  test("reclaims a stale legacy pid lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccl-lock-"));
    dirs.push(dir);
    const path = join(dir, "run.lock");
    await mkdir(path);
    await writeFile(join(path, "pid"), "99999999");
    const release = await acquireProcessLock(path);
    await release();
  });

  test("reclaims a lock whose pid has been reused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccl-lock-"));
    dirs.push(dir);
    const path = join(dir, "run.lock");
    await mkdir(path);
    await writeFile(join(path, "owner.json"), JSON.stringify({
      pid: process.pid,
      token: "stale-owner",
      startedAt: "Mon Jan  1 00:00:00 2001",
    }));
    const release = await acquireProcessLock(path);
    await release();
  });
});
