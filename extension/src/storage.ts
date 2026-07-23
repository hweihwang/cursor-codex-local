import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeHelperState, type HelperState } from "./state.ts";

export async function atomicWrite(file: string, contents: string): Promise<void> {
  await ensurePrivateDirectory(path.dirname(file));
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let renamed = false;
  try {
    await fs.promises.writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
    await fs.promises.rename(temporary, file);
    renamed = true;
    await fs.promises.chmod(file, 0o600);
  } finally {
    if (!renamed) await fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

export async function mutateHelperState(
  file: string,
  lockPath: string,
  mutator: (state: HelperState) => HelperState,
): Promise<HelperState> {
  return withFileLock(lockPath, async () => {
    const current = normalizeHelperState(await readJson<unknown>(file));
    const next = mutator(current);
    await atomicWrite(file, `${JSON.stringify(next)}\n`);
    return next;
  });
}

export async function withFileLock<T>(lockPath: string, action: () => Promise<T>): Promise<T> {
  const release = await acquireFileLock(lockPath);
  try {
    return await action();
  } finally {
    await release();
  }
}

export async function acquireFileLock(lockPath: string): Promise<() => Promise<void>> {
  await ensurePrivateDirectory(path.dirname(lockPath));
  const owner = { pid: process.pid, token: crypto.randomUUID() };
  for (let attempt = 0; attempt < 500; attempt += 1) {
    let created = false;
    try {
      await fs.promises.mkdir(lockPath, { mode: 0o700 });
      created = true;
      await fs.promises.writeFile(path.join(lockPath, "owner.json"), JSON.stringify(owner), { mode: 0o600, flag: "wx" });
      if ((await readLockOwner(lockPath))?.token !== owner.token) throw new Error("file lock ownership was lost");
      return async () => {
        if ((await readLockOwner(lockPath))?.token === owner.token) {
          await fs.promises.rm(lockPath, { recursive: true, force: true });
        }
      };
    } catch (error) {
      if (created) {
        await fs.promises.rm(lockPath, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readLockOwner(lockPath);
      if (existing && processIsAlive(existing.pid)) {
        await delay(10);
        continue;
      }
      if (!existing && Date.now() - await lockMtime(lockPath) < 2_000) {
        await delay(10);
        continue;
      }
      const quarantine = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`;
      try {
        await fs.promises.rename(lockPath, quarantine);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw renameError;
      }
      const moved = await readLockOwner(quarantine);
      if (existing?.token !== moved?.token && moved && processIsAlive(moved.pid)) {
        await fs.promises.rename(quarantine, lockPath).catch(() => {});
        await delay(10);
        continue;
      }
      await fs.promises.rm(quarantine, { recursive: true, force: true });
    }
  }
  throw new Error("timed out acquiring file lock");
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(directory, 0o700);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.promises.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function readLockOwner(lockPath: string): Promise<{ pid: number; token: string } | null> {
  try {
    const value = JSON.parse(await fs.promises.readFile(path.join(lockPath, "owner.json"), "utf8")) as Record<string, unknown>;
    return Number.isSafeInteger(value.pid) && Number(value.pid) > 0 && typeof value.token === "string"
      ? { pid: Number(value.pid), token: value.token } : null;
  } catch {
    const legacy = Number.parseInt((await fs.promises.readFile(path.join(lockPath, "pid"), "utf8").catch(() => "")).trim(), 10);
    return Number.isSafeInteger(legacy) && legacy > 0 ? { pid: legacy, token: `legacy:${legacy}` } : null;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function lockMtime(lockPath: string): Promise<number> {
  try {
    return (await fs.promises.stat(lockPath)).mtimeMs;
  } catch {
    return Date.now();
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
