import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import {
  cursorEndpointMatches,
  leaderId,
  proxyBaseUrl,
  proxyIsReady,
  type CursorApiState,
  type ProxyRuntime,
} from "./state.ts";
import { atomicWrite, mutateHelperState, withFileLock } from "./storage.ts";

const execFileAsync = promisify(execFile);
const APP_DIR = path.join(os.homedir(), ".cursor-codex-local");
const RUNTIME_PATH = path.join(APP_DIR, "runtime.json");
const MODE_PATH = path.join(APP_DIR, "mode");
const WINDOWS_PATH = path.join(APP_DIR, "helper-windows.json");
const LOCK_PATH = path.join(APP_DIR, "helper-windows.lock");
const REPAIR_LOCK_PATH = path.join(APP_DIR, "cursor-api-mode.lock");
const STORAGE_KEY = "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";
const TOGGLE_COMMAND = "aiSettings.usingOpenAIKey.toggle";
const HEARTBEAT_MS = 2_000;
const CLIENT_STALE_MS = 8_000;
const PROXY_STALE_MS = 8_000;
const KEY_POLL_MS = 5_000;
const TOGGLE_SETTLE_MS = 2_000;

let controller: KeyFixController | null = null;

export async function activate(context: any): Promise<void> {
  controller = new KeyFixController(context);
  context.subscriptions.push(
    vscode.commands.registerCommand("cursorCodexLocal.toggleMode", () => controller?.toggleMode()),
    vscode.commands.registerCommand("cursorCodexLocal.copyBaseUrl", () => controller?.copyBaseUrl()),
    vscode.commands.registerCommand("cursorCodexLocal.repairBaseUrl", () => controller?.repairBaseUrl()),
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
  private initialCheck: ReturnType<typeof setTimeout> | null = null;
  private watcher: fs.FSWatcher | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private leader = false;
  private nextKeyCheck = 0;
  private endpointState: "unknown" | "matching" | "stale" = "unknown";
  private checkedEndpointUrl: string | null = null;
  private warnedMismatchUrl: string | null = null;

  constructor(private readonly context: any) {
    this.stateDbPath = path.join(path.dirname(context.globalStorageUri.fsPath), "state.vscdb");
    this.status.command = "cursorCodexLocal.toggleMode";
    this.status.show();
  }

  async start(): Promise<void> {
    await fs.promises.mkdir(APP_DIR, { recursive: true, mode: 0o700 });
    await this.tick();
    this.initialCheck = setTimeout(() => {
      this.initialCheck = null;
      void this.checkAndRefresh();
    }, 1_500);
    this.timer = setInterval(() => void this.tick(), HEARTBEAT_MS);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.initialCheck) clearTimeout(this.initialCheck);
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.status.dispose();
    await mutateHelperState(WINDOWS_PATH, LOCK_PATH, (state) => {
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
    const baseUrl = proxyBaseUrl(runtime)!;
    await vscode.env.clipboard.writeText(baseUrl);
    void vscode.window.showInformationMessage("Cursor Codex Local base URL copied.");
  }

  async repairBaseUrl(): Promise<void> {
    await this.copyBaseUrl();
    await vscode.commands.executeCommand("workbench.action.openSettings", "OpenAI Base URL");
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const state = await mutateHelperState(WINDOWS_PATH, LOCK_PATH, (current) => {
      const now = Date.now();
      current.clients = Object.fromEntries(Object.entries(current.clients).filter(([, client]) => now - client.lastSeenAt <= CLIENT_STALE_MS));
      current.clients[this.windowId] = { lastSeenAt: now };
      return current;
    }).catch(() => null);
    const wasLeader = this.leader;
    this.leader = !!state && leaderId(state, Date.now(), CLIENT_STALE_MS) === this.windowId;
    if (this.leader !== wasLeader) this.reconcileWatcher();
    if (Date.now() >= this.nextKeyCheck) {
      this.nextKeyCheck = Date.now() + KEY_POLL_MS;
      await this.checkAndFix();
    }
    await this.refreshStatus();
  }

  private reconcileWatcher(): void {
    this.watcher?.close();
    this.watcher = null;
    if (!this.leader || !fs.existsSync(path.dirname(this.stateDbPath))) return;
    try {
      this.watcher = fs.watch(path.dirname(this.stateDbPath), (_event, filename) => {
        if (!filename?.toString().startsWith("state.vscdb")) return;
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => void this.checkAndRefresh(), 300);
      });
    } catch {
      // Polling remains active.
    }
  }

  private async checkAndRefresh(): Promise<void> {
    await this.checkAndFix();
    await this.refreshStatus();
  }

  private async checkAndFix(userInitiated = false): Promise<void> {
    if (this.running || this.stopped) return;
    const canRepair = this.leader || userInitiated;
    this.running = true;
    try {
      const [runtime, localMode] = await Promise.all([readJson<ProxyRuntime>(RUNTIME_PATH), readLocalMode()]);
      if (!localMode) {
        this.endpointState = "unknown";
        this.checkedEndpointUrl = null;
        if (canRepair) await this.reconcileCursorApiMode(userInitiated);
        return;
      }
      if (!proxyIsReady(runtime, Date.now(), PROXY_STALE_MS)) {
        this.endpointState = "unknown";
        this.checkedEndpointUrl = null;
        return;
      }
      const current = await this.readCursorApiState();
      const expected = proxyBaseUrl(runtime);
      this.checkedEndpointUrl = expected;
      if (!cursorEndpointMatches(runtime, current?.openAIBaseUrl)) {
        this.endpointState = "stale";
        if (canRepair) await this.reconcileCursorApiMode(userInitiated);
        if (canRepair && expected && this.warnedMismatchUrl !== expected) {
          this.warnedMismatchUrl = expected;
          const action = await vscode.window.showWarningMessage(
            "Cursor's OpenAI Base URL does not match the running Codex Local endpoint.",
            "Copy URL and Open Settings",
          );
          if (action) await this.repairBaseUrl();
        }
        return;
      }
      this.endpointState = "matching";
      this.warnedMismatchUrl = null;
      if (canRepair) await this.reconcileCursorApiMode(userInitiated);
    } catch (error) {
      this.checkedEndpointUrl = null;
      console.warn(`[cursor-codex-local] key check failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async disableKeyIfNeeded(): Promise<void> {
    try {
      await this.reconcileCursorApiMode(true);
    } catch (error) {
      console.warn(`[cursor-codex-local] could not disable custom API mode: ${String(error)}`);
    }
  }

  private async reconcileCursorApiMode(userInitiated: boolean): Promise<void> {
    if (this.stopped || (!this.leader && !userInitiated)) return;
    await withFileLock(REPAIR_LOCK_PATH, async () => {
      if (this.stopped) return;
      const [runtime, localMode] = await Promise.all([readJson<ProxyRuntime>(RUNTIME_PATH), readLocalMode()]);
      if (localMode && !proxyIsReady(runtime, Date.now(), PROXY_STALE_MS)) return;
      const current = await this.readCursorApiState();
      if (typeof current?.useOpenAIKey !== "boolean") return;
      const desired = localMode && cursorEndpointMatches(runtime, current.openAIBaseUrl);
      if (current.useOpenAIKey === desired) return;
      await vscode.commands.executeCommand(TOGGLE_COMMAND);
      const deadline = Date.now() + TOGGLE_SETTLE_MS;
      while (Date.now() < deadline) {
        if ((await this.readCursorApiState())?.useOpenAIKey === desired) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("Cursor API mode toggle did not settle");
    });
  }

  private async readCursorApiState(): Promise<CursorApiState | undefined> {
    if (!fs.existsSync(this.stateDbPath)) return undefined;
    const escaped = STORAGE_KEY.replaceAll("'", "''");
    const query = `SELECT value FROM ItemTable WHERE key = '${escaped}';`;
    const { stdout } = await execFileAsync("/usr/bin/sqlite3", ["-readonly", this.stateDbPath, query], { maxBuffer: 16 * 1024 * 1024 });
    const raw = stdout.trim();
    if (!raw) return undefined;
    return JSON.parse(raw) as CursorApiState;
  }

  private async refreshStatus(): Promise<void> {
    const [runtime, localMode] = await Promise.all([readJson<ProxyRuntime>(RUNTIME_PATH), readLocalMode()]);
    const ready = proxyIsReady(runtime, Date.now(), PROXY_STALE_MS);
    if (!ready) {
      this.endpointState = "unknown";
      this.checkedEndpointUrl = null;
      this.status.text = "$(circle-slash) Codex Local";
      this.status.tooltip = "Proxy stopped. Click to switch API mode.";
      this.status.command = "cursorCodexLocal.toggleMode";
      return;
    }
    if (!localMode) {
      this.checkedEndpointUrl = null;
      this.status.text = "$(debug-disconnect) Cursor Built-ins";
      this.status.tooltip = "Cursor built-in model mode. Click to use Codex Local.";
      this.status.command = "cursorCodexLocal.toggleMode";
      return;
    }
    const expected = proxyBaseUrl(runtime);
    if (this.checkedEndpointUrl !== expected) {
      this.endpointState = "unknown";
      this.nextKeyCheck = 0;
      this.status.text = "$(sync~spin) Codex URL Checking";
      this.status.tooltip = "Checking Cursor's OpenAI Base URL before enabling custom API mode.";
      this.status.command = "cursorCodexLocal.repairBaseUrl";
      return;
    }
    if (this.endpointState === "stale") {
      this.status.text = "$(warning) Codex URL Stale";
      this.status.tooltip = "Cursor's OpenAI Base URL is stale. Click to copy the current URL and open settings.";
      this.status.command = "cursorCodexLocal.repairBaseUrl";
      return;
    }
    this.status.command = "cursorCodexLocal.toggleMode";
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
