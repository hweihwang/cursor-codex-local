import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { leaderId, normalizeHelperState, proxyIsReady, type HelperState, type ProxyRuntime } from "./state.ts";

const execFileAsync = promisify(execFile);
const APP_DIR = path.join(os.homedir(), ".cursor-codex-local");
const RUNTIME_PATH = path.join(APP_DIR, "runtime.json");
const MODE_PATH = path.join(APP_DIR, "mode");
const WINDOWS_PATH = path.join(APP_DIR, "helper-windows.json");
const LOCK_PATH = path.join(APP_DIR, "helper-windows.lock");
const STORAGE_KEY = "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";
const TOGGLE_COMMAND = "aiSettings.usingOpenAIKey.toggle";
const HEARTBEAT_MS = 2_000;
const CLIENT_STALE_MS = 8_000;
const PROXY_STALE_MS = 8_000;
const KEY_POLL_MS = 5_000;

let controller: KeyFixController | null = null;

export async function activate(context: any): Promise<void> {
  controller = new KeyFixController(context);
  context.subscriptions.push(
    vscode.commands.registerCommand("cursorCodexLocal.toggleMode", () => controller?.toggleMode()),
    vscode.commands.registerCommand("cursorCodexLocal.copyBaseUrl", () => controller?.copyBaseUrl()),
    controller,
  );
  await controller.start();
}

export async function deactivate(): Promise<void> {
  await controller?.stop();
  controller = null;
}

class KeyFixController {
  private readonly windowId = `${process.pid}-${crypto.randomUUID()}`;
  private readonly stateDbPath: string;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private timer: ReturnType<typeof setInterval> | null = null;
  private watcher: fs.FSWatcher | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private leader = false;
  private nextKeyCheck = 0;

  constructor(private readonly context: any) {
    this.stateDbPath = path.join(path.dirname(context.globalStorageUri.fsPath), "state.vscdb");
    this.status.command = "cursorCodexLocal.toggleMode";
    this.status.show();
  }

  async start(): Promise<void> {
    await fs.promises.mkdir(APP_DIR, { recursive: true, mode: 0o700 });
    await this.tick();
    setTimeout(() => void this.checkAndFix(), 1_500);
    this.timer = setInterval(() => void this.tick(), HEARTBEAT_MS);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.status.dispose();
    await mutateHelperState((state) => {
      delete state.clients[this.windowId];
      return state;
    }).catch(() => {});
  }

  dispose(): void {
    void this.stop();
  }

  async toggleMode(): Promise<void> {
    const local = await readLocalMode();
    await atomicWrite(MODE_PATH, local ? "builtins\n" : "local\n");
    if (local) await this.disableKeyIfNeeded();
    else await this.checkAndFix(true);
    await this.refreshStatus();
  }

  async copyBaseUrl(): Promise<void> {
    const runtime = await readJson<ProxyRuntime>(RUNTIME_PATH);
    if (!proxyIsReady(runtime, Date.now(), PROXY_STALE_MS) || !runtime) {
      void vscode.window.showWarningMessage("Cursor Codex Local proxy is not ready.");
      return;
    }
    const baseUrl = runtime.tunnelUrl ? `${runtime.tunnelUrl}/v1` : `http://127.0.0.1:${runtime.port}/v1`;
    await vscode.env.clipboard.writeText(baseUrl);
    void vscode.window.showInformationMessage("Cursor Codex Local base URL copied.");
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const state = await mutateHelperState((current) => {
      const now = Date.now();
      current.clients = Object.fromEntries(Object.entries(current.clients).filter(([, client]) => now - client.lastSeenAt <= CLIENT_STALE_MS));
      current.clients[this.windowId] = { lastSeenAt: now };
      return current;
    }).catch(() => null);
    const wasLeader = this.leader;
    this.leader = !!state && leaderId(state, Date.now(), CLIENT_STALE_MS) === this.windowId;
    if (this.leader !== wasLeader) this.reconcileWatcher();
    await this.refreshStatus();
    if (this.leader && Date.now() >= this.nextKeyCheck) {
      this.nextKeyCheck = Date.now() + KEY_POLL_MS;
      await this.checkAndFix();
    }
  }

  private reconcileWatcher(): void {
    this.watcher?.close();
    this.watcher = null;
    if (!this.leader || !fs.existsSync(path.dirname(this.stateDbPath))) return;
    try {
      this.watcher = fs.watch(path.dirname(this.stateDbPath), (_event, filename) => {
        if (!filename?.toString().startsWith("state.vscdb")) return;
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => void this.checkAndFix(), 300);
      });
    } catch {
      // Polling remains active.
    }
  }

  private async checkAndFix(userInitiated = false): Promise<void> {
    if (this.running || this.stopped || (!this.leader && !userInitiated)) return;
    this.running = true;
    try {
      const [runtime, localMode] = await Promise.all([readJson<ProxyRuntime>(RUNTIME_PATH), readLocalMode()]);
      if (!localMode) {
        await this.disableKeyIfNeeded();
        return;
      }
      if (!proxyIsReady(runtime, Date.now(), PROXY_STALE_MS)) return;
      const current = await this.readUseOpenAiKey();
      if (current === false) await vscode.commands.executeCommand(TOGGLE_COMMAND);
    } catch (error) {
      console.warn(`[cursor-codex-local] key check failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async disableKeyIfNeeded(): Promise<void> {
    try {
      if (await this.readUseOpenAiKey() === true) await vscode.commands.executeCommand(TOGGLE_COMMAND);
    } catch (error) {
      console.warn(`[cursor-codex-local] could not disable custom API mode: ${String(error)}`);
    }
  }

  private async readUseOpenAiKey(): Promise<boolean | undefined> {
    if (!fs.existsSync(this.stateDbPath)) return undefined;
    const escaped = STORAGE_KEY.replaceAll("'", "''");
    const query = `SELECT value FROM ItemTable WHERE key = '${escaped}';`;
    const { stdout } = await execFileAsync("/usr/bin/sqlite3", [this.stateDbPath, query], { maxBuffer: 16 * 1024 * 1024 });
    const raw = stdout.trim();
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { useOpenAIKey?: boolean };
    return parsed.useOpenAIKey;
  }

  private async refreshStatus(): Promise<void> {
    const [runtime, localMode] = await Promise.all([readJson<ProxyRuntime>(RUNTIME_PATH), readLocalMode()]);
    const ready = proxyIsReady(runtime, Date.now(), PROXY_STALE_MS);
    if (!ready) {
      this.status.text = "$(circle-slash) Codex Local";
      this.status.tooltip = "Proxy stopped. Click to switch API mode.";
      return;
    }
    if (!localMode) {
      this.status.text = "$(debug-disconnect) Cursor Built-ins";
      this.status.tooltip = "Cursor built-in model mode. Click to use Codex Local.";
      return;
    }
    this.status.text = "$(radio-tower) Codex Local";
    this.status.tooltip = this.leader
      ? "Custom API mode active; this window repairs the API-key toggle. Click to use Cursor built-ins."
      : "Custom API mode active; another Cursor window repairs the API-key toggle. Click to use Cursor built-ins.";
  }
}

async function readLocalMode(): Promise<boolean> {
  try { return (await fs.promises.readFile(MODE_PATH, "utf8")).trim() !== "builtins"; }
  catch { return true; }
}

async function readJson<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await fs.promises.readFile(file, "utf8")) as T; }
  catch { return null; }
}

async function atomicWrite(file: string, contents: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.promises.chmod(path.dirname(file), 0o700);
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

async function mutateHelperState(mutator: (state: HelperState) => HelperState): Promise<HelperState> {
  const release = await acquireLock();
  try {
    const current = normalizeHelperState(await readJson<unknown>(WINDOWS_PATH));
    const next = mutator(current);
    await atomicWrite(WINDOWS_PATH, `${JSON.stringify(next)}\n`);
    return next;
  } finally {
    await release();
  }
}

async function acquireLock(): Promise<() => Promise<void>> {
  await fs.promises.mkdir(APP_DIR, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(APP_DIR, 0o700);
  const owner = { pid: process.pid, token: crypto.randomUUID() };
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      await fs.promises.mkdir(LOCK_PATH, { mode: 0o700 });
      await fs.promises.writeFile(path.join(LOCK_PATH, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
      if ((await readLockOwner(LOCK_PATH))?.token !== owner.token) throw new Error("helper-state lock ownership was lost");
      return async () => {
        if ((await readLockOwner(LOCK_PATH))?.token === owner.token) {
          await fs.promises.rm(LOCK_PATH, { recursive: true, force: true });
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await readLockOwner(LOCK_PATH);
      if (existing && processIsAlive(existing.pid)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }
      if (!existing && Date.now() - await lockMtime(LOCK_PATH) < 2_000) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }
      const quarantine = `${LOCK_PATH}.stale.${process.pid}.${crypto.randomUUID()}`;
      try {
        await fs.promises.rename(LOCK_PATH, quarantine);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw renameError;
      }
      const moved = await readLockOwner(quarantine);
      if (existing?.token !== moved?.token && moved && processIsAlive(moved.pid)) {
        await fs.promises.rename(quarantine, LOCK_PATH).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 10));
        continue;
      }
      await fs.promises.rm(quarantine, { recursive: true, force: true });
    }
  }
  throw new Error("timed out acquiring helper-state lock");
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
