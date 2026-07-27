import { AppError } from "./errors.ts";
import type { Logger } from "./log.ts";

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const READY_TIMEOUT_MS = 30_000;
const READY_RETRY_MS = 250;

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RunningTunnel {
  readonly exited: Promise<number>;
  stop(): Promise<void>;
}

export interface StartedTunnel {
  tunnel: RunningTunnel;
  url: string;
}

export interface TunnelConnectOptions {
  connect: (signal: AbortSignal) => Promise<StartedTunnel>;
  onUnavailable: (message: string) => Promise<void> | void;
  signal: AbortSignal;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

export interface TunnelSupervisorOptions {
  restart: (signal: AbortSignal) => Promise<StartedTunnel>;
  onUnavailable: (message: string) => Promise<void> | void;
  onReady: (url: string, previousUrl: string) => Promise<void> | void;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export async function connectTunnelWithRetry(options: TunnelConnectOptions): Promise<StartedTunnel | null> {
  let delay = options.initialDelayMs ?? 5_000;
  const maxDelay = options.maxDelayMs ?? 60_000;
  while (!options.signal.aborted) {
    try {
      return await options.connect(options.signal);
    } catch (error) {
      if (options.signal.aborted) return null;
      const message = `Cloudflare tunnel startup failed: ${error instanceof Error ? error.message : String(error)}`;
      try {
        await abortable(Promise.resolve().then(() => options.onUnavailable(message)), options.signal);
      } catch {
        if (options.signal.aborted) return null;
      }
      try {
        const sleep = options.sleep ? options.sleep(delay, options.signal) : Bun.sleep(delay);
        await abortable(sleep, options.signal);
      } catch (error) {
        if (options.signal.aborted) return null;
        throw error;
      }
      delay = Math.min(delay * 2, maxDelay);
    }
  }
  return null;
}

export class TunnelSupervisor {
  private current: StartedTunnel;
  private stopped = false;
  private monitorPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly shutdown = new AbortController();

  constructor(initial: StartedTunnel, private readonly options: TunnelSupervisorOptions) {
    this.current = initial;
  }

  start(): void {
    if (this.stopped) return;
    this.monitorPromise ??= this.monitor();
  }

  stop(): Promise<void> {
    return this.stopPromise ??= this.stopOnce();
  }

  private async stopOnce(): Promise<void> {
    this.stopped = true;
    this.shutdown.abort(new DOMException("Cloudflare tunnel supervisor stopped", "AbortError"));
    try {
      await this.current.tunnel.stop();
    } finally {
      await this.monitorPromise?.catch(() => {});
    }
  }

  private async monitor(): Promise<void> {
    const signal = this.shutdown.signal;
    while (!this.stopped) {
      const observed = this.current;
      let code: number;
      try {
        code = await abortable(observed.tunnel.exited, signal);
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      if (this.stopped || this.current !== observed) continue;
      await this.reportUnavailable(`Cloudflare tunnel stopped unexpectedly (code ${code})`);
      let delay = 250;
      while (!this.stopped) {
        try {
          const sleep = this.options.sleep
            ? this.options.sleep(delay, signal)
            : Bun.sleep(delay);
          await abortable(sleep, signal);
          if (signal.aborted) return;
          const restarting = Promise.resolve().then(() => this.options.restart(signal));
          void restarting.then((late) => {
            if (signal.aborted) void late.tunnel.stop().catch(() => {});
          }, () => {});
          const restarted = await abortable(restarting, signal);
          if (signal.aborted) {
            await restarted.tunnel.stop();
            return;
          }
          const previousUrl = observed.url;
          this.current = restarted;
          let publicationDelay = 250;
          while (!this.stopped) {
            try {
              await abortable(Promise.resolve().then(() => this.options.onReady(restarted.url, previousUrl)), signal);
              break;
            } catch (error) {
              if (signal.aborted) return;
              await this.reportUnavailable(`Cloudflare tunnel restored, but readiness publication failed: ${error instanceof Error ? error.message : String(error)}`);
              const sleep = this.options.sleep
                ? this.options.sleep(publicationDelay, signal)
                : Bun.sleep(publicationDelay);
              await abortable(sleep, signal);
              publicationDelay = Math.min(publicationDelay * 2, 4_000);
            }
          }
          if (this.stopped) return;
          break;
        } catch (error) {
          if (signal.aborted) return;
          await this.reportUnavailable(`Could not restart Cloudflare tunnel: ${error instanceof Error ? error.message : String(error)}`);
          delay = Math.min(delay * 2, 4_000);
        }
      }
    }
  }

  private async reportUnavailable(message: string): Promise<void> {
    if (this.shutdown.signal.aborted) return;
    try {
      await abortable(Promise.resolve().then(() => this.options.onUnavailable(message)), this.shutdown.signal);
    } catch {
      // Observer failures must not stop tunnel recovery.
    }
  }
}

export function cloudflaredArgs(port: number): string[] {
  return [
    "tunnel", "--url", `http://127.0.0.1:${port}`,
    "--config", "/dev/null",
    "--edge-ip-version", "4",
    "--no-autoupdate",
  ];
}

export function namedTunnelArgs(port: number, tunnelId: string): string[] {
  return [
    "tunnel", "--config", "/dev/null", "--no-autoupdate",
    "run", "--url", `http://127.0.0.1:${port}`, tunnelId,
  ];
}

export function extractQuickTunnelUrl(text: string): string | null {
  const matches = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi) ?? [];
  for (const match of matches) {
    try {
      const url = new URL(match);
      if (url.protocol === "https:" && /^[a-z0-9-]+\.trycloudflare\.com$/i.test(url.hostname)) return url.origin;
    } catch {
      // Continue scanning output.
    }
  }
  return null;
}

export function hasRegisteredTunnelConnection(text: string): boolean {
  return /registered tunnel connection/i.test(text);
}

export function cloudflaredErrorSummary(text: string): string | null {
  const line = text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .reverse()
    .find((value) => /\b(?:ERR|FTL)\b|error|fail|too many|rate.?limit/i.test(value));
  if (!line) return null;
  const quoted = line.match(/\berror="([^"]+)"/i)?.[1];
  const message = quoted ?? line.replace(/^.*?\b(?:ERR|FTL)\b\s*/i, "").split(/\s+\w+=/)[0]!;
  return message
    .replace(/\b(token|secret|password|authorization|credential|key)=("[^"]*"|\S+)/gi, "$1=[redacted]")
    .replace(/https?:\/\/\S+/gi, (value) => {
      try {
        const url = new URL(value);
        url.username = "";
        url.password = "";
        url.search = "";
        url.hash = "";
        return url.toString();
      } catch {
        return "[redacted-url]";
      }
    })
    .slice(0, 512);
}

export async function waitForQuickTunnelBoundary(
  origin: string,
  options: {
    expectedInstanceNonce: string;
    fetchFn?: FetchFn;
    timeoutMs?: number;
    retryMs?: number;
    initialDelayMs?: number;
    failFastOnDnsError?: boolean;
    signal?: AbortSignal | undefined;
  },
): Promise<void> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
  if (options.initialDelayMs) await abortable(Bun.sleep(options.initialDelayMs), options.signal);
  const deadline = Date.now() + timeoutMs;
  let lastFailure = "not reachable";
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    try {
      const requestTimeoutMs = Math.max(1, Math.min(3_000, deadline - Date.now()));
      const health = await fetchFn(`${origin}/health`, { signal: combinedTimeoutSignal(requestTimeoutMs, options.signal) });
      const healthStatus = health.status;
      if (healthStatus === 200) {
        const healthBody = await health.json().catch(() => null) as Record<string, unknown> | null;
        await health.body?.cancel().catch(() => {});
        if (healthBody?.status === "ok" && healthBody.instance_nonce === options.expectedInstanceNonce) {
          const models = await fetchFn(`${origin}/v1/models`, { signal: combinedTimeoutSignal(requestTimeoutMs, options.signal) });
          const modelsStatus = models.status;
          await models.body?.cancel().catch(() => {});
          if (modelsStatus === 401) return;
          lastFailure = `/v1/models returned HTTP ${modelsStatus}`;
        } else {
          lastFailure = "/health reached a different proxy instance";
        }
      } else {
        await health.body?.cancel().catch(() => {});
        lastFailure = `/health returned HTTP ${healthStatus}`;
      }
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      if (options.failFastOnDnsError && code === "ENOTFOUND") {
        throw new AppError("quick tunnel hostname was not published to DNS");
      }
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining > 0) await abortable(Bun.sleep(Math.min(options.retryMs ?? READY_RETRY_MS, remaining)), options.signal);
  }
  throw new AppError(`quick tunnel did not become reachable within ${timeoutMs}ms: ${lastFailure}`);
}

export class QuickTunnel {
  private process: ReturnType<typeof Bun.spawn> | null = null;
  private stopped = false;
  private exitCode: number | null = null;
  readonly exited: Promise<number>;
  private resolveExited!: (code: number) => void;

  private constructor(private readonly logger: Logger) {
    this.exited = new Promise((resolve) => { this.resolveExited = resolve; });
  }

  static async startWithUrl(
    port: number,
    logger: Logger,
    executable = "cloudflared",
    signal?: AbortSignal,
  ): Promise<{ tunnel: QuickTunnel; url: string }> {
    const tunnel = new QuickTunnel(logger);
    const url = await tunnel.spawn(cloudflaredArgs(port), executable, null, signal);
    return { tunnel, url };
  }

  static async startNamed(
    port: number,
    tunnelId: string,
    origin: string,
    logger: Logger,
    executable = "cloudflared",
    signal?: AbortSignal,
  ): Promise<{ tunnel: QuickTunnel; url: string }> {
    const tunnel = new QuickTunnel(logger);
    const url = await tunnel.spawn(namedTunnelArgs(port, tunnelId), executable, origin, signal);
    return { tunnel, url };
  }

  private async spawn(args: string[], executable: string, expectedUrl: string | null, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw abortReason(signal);
    this.process = Bun.spawn([executable, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    });
    let publishedUrl: string | null = expectedUrl;
    let registered = false;
    let outputTail = "";
    let resolveReady!: (url: string) => void;
    const readyPromise = new Promise<string>((resolve) => { resolveReady = resolve; });
    const maybeReady = () => {
      if (publishedUrl && registered) resolveReady(publishedUrl);
    };
    const onUrl = (url: string) => { publishedUrl = url; maybeReady(); };
    const onRegistered = () => { registered = true; maybeReady(); };
    const onOutput = (text: string) => { outputTail = `${outputTail}${text}`.slice(-16 * 1024); };
    const outputReaders = [
      consumeOutput(this.process.stdout as ReadableStream<Uint8Array>, onUrl, onRegistered, onOutput, this.logger),
      consumeOutput(this.process.stderr as ReadableStream<Uint8Array>, onUrl, onRegistered, onOutput, this.logger),
    ];
    void this.process.exited.then((code) => {
      this.exitCode = code;
      this.resolveExited(code);
      if (!this.stopped && code !== 0) this.logger.error(`cloudflared exited with code ${code}`);
    });
    try {
      return await abortable(Promise.race([
        readyPromise,
        Bun.sleep(START_TIMEOUT_MS).then(() => { throw new AppError("cloudflared did not publish and register a tunnel within 30 seconds"); }),
        this.process.exited.then(async (code) => {
          await Promise.allSettled(outputReaders);
          const detail = cloudflaredErrorSummary(outputTail);
          throw new AppError(`cloudflared exited before registering a tunnel (code ${code})${detail ? `: ${detail}` : ""}`);
        }),
      ]), signal);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.process || this.stopped) return;
    this.stopped = true;
    if (this.exitCode !== null) return;
    this.process.kill("SIGTERM");
    const exited = await Promise.race([this.process.exited.then(() => true), Bun.sleep(STOP_TIMEOUT_MS).then(() => false)]);
    if (!exited) {
      this.process.kill("SIGKILL");
      await this.process.exited;
    }
  }
}

function combinedTimeoutSignal(milliseconds: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function consumeOutput(
  stream: ReadableStream<Uint8Array>,
  onUrl: (url: string) => void,
  onRegistered: () => void,
  onOutput: (text: string) => void,
  logger: Logger,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      onOutput(text);
      buffer += text;
      const url = extractQuickTunnelUrl(buffer);
      if (url) onUrl(url);
      if (hasRegisteredTunnelConnection(buffer)) onRegistered();
      if (buffer.length > 64 * 1024) buffer = buffer.slice(-16 * 1024);
    }
  } catch (error) {
    logger.verbose(`cloudflared output reader stopped: ${(error as Error).message}`);
  } finally {
    reader.releaseLock();
  }
}
