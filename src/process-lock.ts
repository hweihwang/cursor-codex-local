import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PROCESS_LOCK_PATH } from "./constants.ts";
import { ensurePrivateDir } from "./fs.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface LockOwner {
  pid: number;
  token: string;
  startedAt?: string;
}

export async function acquireProcessLock(path = PROCESS_LOCK_PATH): Promise<() => Promise<void>> {
  await ensurePrivateDir(dirname(path));
  const startedAt = await processStartedAt(process.pid);
  if (!startedAt) throw new Error("could not identify the lock owner process");
  const owner: LockOwner = { pid: process.pid, token: crypto.randomUUID(), startedAt };
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let created = false;
    try {
      await mkdir(path, { mode: 0o700 });
      created = true;
      await writeFile(join(path, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
      const verified = await readOwner(path);
      if (verified?.token !== owner.token) throw new Error("process lock ownership was lost during acquisition");
      return async () => {
        if ((await readOwner(path))?.token === owner.token) await rm(path, { recursive: true, force: true });
      };
    } catch (error) {
      if (created) {
        await rm(path, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readOwner(path);
      if (existing && await ownerIsAlive(existing)) {
        throw new Error(`another cursor-codex-local process is running (pid ${existing.pid})`);
      }
      if (!existing && Date.now() - await lockMtime(path) < 2_000) {
        await Bun.sleep(20);
        continue;
      }
      const quarantine = `${path}.stale.${process.pid}.${crypto.randomUUID()}`;
      try {
        await rename(path, quarantine);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw renameError;
      }
      const moved = await readOwner(quarantine);
      if (existing?.token !== moved?.token && moved && await ownerIsAlive(moved)) {
        await rename(quarantine, path).catch(() => {});
        await Bun.sleep(20);
        continue;
      }
      await rm(quarantine, { recursive: true, force: true });
    }
  }
  throw new Error("could not acquire process lock");
}

async function readOwner(path: string): Promise<LockOwner | null> {
  try {
    const value = JSON.parse(await readFile(join(path, "owner.json"), "utf8")) as Record<string, unknown>;
    return Number.isSafeInteger(value.pid) && Number(value.pid) > 0 && typeof value.token === "string"
      ? {
        pid: Number(value.pid),
        token: value.token,
        ...(typeof value.startedAt === "string" && value.startedAt ? { startedAt: value.startedAt } : {}),
      }
      : null;
  } catch {
    const legacy = Number.parseInt((await readFile(join(path, "pid"), "utf8").catch(() => "")).trim(), 10);
    return Number.isSafeInteger(legacy) && legacy > 0 ? { pid: legacy, token: `legacy:${legacy}` } : null;
  }
}

async function ownerIsAlive(owner: LockOwner): Promise<boolean> {
  if (!isAlive(owner.pid)) return false;
  if (!owner.startedAt) return true;
  return await processStartedAt(owner.pid) === owner.startedAt;
}

async function processStartedAt(pid: number): Promise<string | null> {
  const child = Bun.spawn(["/bin/ps", "-p", String(pid), "-o", "lstart="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (exitCode !== 0) return null;
  const value = stdout.trim();
  return value || null;
}

async function lockMtime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return Date.now();
  }
}
