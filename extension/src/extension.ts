import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { BUILD_ID } from "../../src/build-id.ts";
import {
  buildsMatch,
  cursorEndpointMatches,
  leaderId,
  proxyBaseUrl,
  proxyIsReady,
  rateLimitSummary,
  recordHelperHeartbeat,
  responseTelemetrySummary,
  shouldToggleCursorApiMode,
  supportedExtensionHost,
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
const SQLITE_TIMEOUT_MS = 2_000;

let controller: KeyFixController | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (!supportedExtensionHost(process.platform, vscode.env.appName)) {
    console.warn(`[cursor-codex-local] unsupported host: ${vscode.env.appName} on ${process.platform}`);
    return;
  }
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
  private pendingTick: Promise<void> | null = null;
  private dbReadAbort: AbortController | null = null;
  private running = false;
  private stopped = false;
  private leader = false;
  private nextKeyCheck = 0;
  private endpointState: "unknown" | "matching" | "stale" = "unknown";
  private checkedEndpointUrl: string | null = null;
  private warnedMismatchUrl: string | null = null;
  private reloadRequested = false;

  constructor(private readonly context: vscode.ExtensionContext) {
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
    this.timer = setInterval(() => this.scheduleTick(), HEARTBEAT_MS);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.initialCheck) clearTimeout(this.initialCheck);
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.dbReadAbort?.abort(new Error("extension stopped"));
    await this.pendingTick?.catch(() => {});
    await mutateHelperState(WINDOWS_PATH, LOCK_PATH, (state) => {
      delete state.clients[this.windowId];
      return state;
    }).catch(() => {});
    this.status.dispose();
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
      return recordHelperHeartbeat(current, this.windowId, Date.now(), CLIENT_STALE_MS, !this.stopped, BUILD_ID);
    }).catch(() => null);
    if (this.stopped) return;
    const wasLeader = this.leader;
    this.leader = !!state && leaderId(state, Date.now(), CLIENT_STALE_MS) === this.windowId;
    if (this.leader !== wasLeader) this.reconcileWatcher();
    if (await this.reloadForInstalledUpgrade()) return;
    if (Date.now() >= this.nextKeyCheck) {
      this.nextKeyCheck = Date.now() + KEY_POLL_MS;
      await this.checkAndFix();
    }
    await this.refreshStatus();
  }

  private scheduleTick(): void {
    if (this.stopped || this.pendingTick) return;
    this.pendingTick = this.tick().finally(() => {
      this.pendingTick = null;
    });
    void this.pendingTick.catch((error) => {
      console.warn(`[cursor-codex-local] heartbeat failed: ${String(error)}`);
    });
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
        if (canRepair) await this.reconcileCursorApiMode(userInitiated);
        return;
      }
      if (!buildsMatch(runtime, BUILD_ID)) {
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
          void (async () => {
            const action = await vscode.window.showWarningMessage(
              "Cursor's OpenAI Base URL does not match the running Codex Local endpoint.",
              "Copy URL and Open Settings",
            );
            if (action && !this.stopped) await this.repairBaseUrl();
          })().catch((error: unknown) => {
            console.warn(`[cursor-codex-local] warning action failed: ${String(error)}`);
          });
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
      const runtimeReady = localMode && proxyIsReady(runtime, Date.now(), PROXY_STALE_MS);
      if (runtimeReady && !buildsMatch(runtime, BUILD_ID)) return;
      const usableRuntime = runtimeReady
        ? runtime
        : null;
      const current = await this.readCursorApiState();
      if (!shouldToggleCursorApiMode(usableRuntime, current, true)) return;
      const desired = cursorEndpointMatches(usableRuntime, current!.openAIBaseUrl);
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
    const abort = new AbortController();
    this.dbReadAbort?.abort(new Error("superseded SQLite read"));
    this.dbReadAbort = abort;
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync("/usr/bin/sqlite3", ["-readonly", this.stateDbPath, query], {
        maxBuffer: 16 * 1024 * 1024,
        timeout: SQLITE_TIMEOUT_MS,
        signal: abort.signal,
      }));
    } finally {
      if (this.dbReadAbort === abort) this.dbReadAbort = null;
    }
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
    if (!buildsMatch(runtime, BUILD_ID)) {
      this.endpointState = "unknown";
      this.checkedEndpointUrl = null;
      this.status.text = "$(sync-ignored) Codex Update Pending";
      this.status.tooltip = `Helper ${shortBuild(BUILD_ID)} is waiting for proxy ${shortBuild(runtime!.buildId)}.`;
      this.status.command = undefined;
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
    const tooltip = this.leader
      ? "Custom API mode active; this window repairs the API-key toggle. Click to use Cursor built-ins."
      : "Custom API mode active; another Cursor window repairs the API-key toggle. Click to use Cursor built-ins.";
    const quota = rateLimitSummary(runtime, Date.now());
    const response = responseTelemetrySummary(runtime, Date.now());
    this.status.tooltip = [tooltip, quota, response].filter((line): line is string => !!line).join("\n");
  }

  private async reloadForInstalledUpgrade(): Promise<boolean> {
    const runtime = await readJson<ProxyRuntime>(RUNTIME_PATH);
    if (!proxyIsReady(runtime, Date.now(), PROXY_STALE_MS) || buildsMatch(runtime, BUILD_ID)) return false;
    if (!this.reloadRequested && await installedBuildId(this.context.extensionPath) === runtime!.buildId) {
      this.reloadRequested = true;
      console.info(`[cursor-codex-local] restarting extension host for build ${shortBuild(runtime!.buildId)}`);
      await vscode.commands.executeCommand("workbench.action.restartExtensionHost");
      return true;
    }
    await this.refreshStatus();
    return true;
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

async function installedBuildId(extensionPath: string): Promise<string | null> {
  const packageJson = await readJson<Record<string, unknown>>(path.join(extensionPath, "package.json"));
  return typeof packageJson?.cursorCodexLocalBuildId === "string" ? packageJson.cursorCodexLocalBuildId : null;
}

function shortBuild(buildId: string): string {
  return buildId.slice(0, 12);
}
