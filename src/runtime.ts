import { APP_DIR, HEARTBEAT_INTERVAL_MS, MODE_PATH, RUNTIME_PATH } from "./constants.ts";
import { atomicWritePrivate, ensurePrivateDir, readTextIfExists, removeIfExists } from "./fs.ts";
import type { RuntimeState } from "./types.ts";

export class RuntimeHeartbeat {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pendingTick: Promise<void> | null = null;
  private stopped = false;
  private state: RuntimeState;

  constructor(port: number) {
    const now = Date.now();
    this.state = {
      schemaVersion: 1,
      pid: process.pid,
      port,
      startedAt: now,
      lastSeenAt: now,
      status: "starting",
      tunnelUrl: null,
      customApiMode: true,
      lastError: null,
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await ensurePrivateDir(APP_DIR);
    this.state.customApiMode = await readCustomApiMode();
    await this.write();
    this.timer = setInterval(() => this.scheduleTick(), HEARTBEAT_INTERVAL_MS);
  }

  async ready(tunnelUrl: string | null): Promise<void> {
    this.state.status = "ready";
    this.state.tunnelUrl = tunnelUrl;
    this.state.lastError = null;
    await this.write();
  }

  async error(message: string): Promise<void> {
    this.state.status = "error";
    this.state.lastError = message;
    await this.write();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.pendingTick?.catch(() => {});
    await removeIfExists(RUNTIME_PATH);
  }

  private scheduleTick(): void {
    if (this.stopped || this.pendingTick) return;
    this.pendingTick = this.tick().finally(() => {
      this.pendingTick = null;
    });
    void this.pendingTick.catch(() => {});
  }

  private async tick(): Promise<void> {
    this.state.customApiMode = await readCustomApiMode();
    this.state.lastSeenAt = Date.now();
    await this.write();
  }

  private async write(): Promise<void> {
    this.state.lastSeenAt = Date.now();
    await atomicWritePrivate(RUNTIME_PATH, `${JSON.stringify(this.state)}\n`);
  }
}

export async function readRuntimeState(path = RUNTIME_PATH): Promise<RuntimeState | null> {
  const raw = await readTextIfExists(path);
  if (!raw) return null;
  try {
    const state = JSON.parse(raw) as RuntimeState;
    return state?.schemaVersion === 1 ? state : null;
  } catch {
    return null;
  }
}

export async function readCustomApiMode(): Promise<boolean> {
  return (await readTextIfExists(MODE_PATH))?.trim() !== "builtins";
}

export async function writeCustomApiMode(enabled: boolean): Promise<void> {
  await atomicWritePrivate(MODE_PATH, enabled ? "local\n" : "builtins\n");
}
