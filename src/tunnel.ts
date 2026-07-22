import { AppError } from "./errors.ts";
import type { Logger } from "./log.ts";

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const READY_TIMEOUT_MS = 30_000;
const READY_RETRY_MS = 250;

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function cloudflaredArgs(port: number): string[] {
  return [
    "tunnel", "--url", `http://127.0.0.1:${port}`,
    "--config", "/dev/null",
    "--edge-ip-version", "4",
    "--no-autoupdate",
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

export async function waitForQuickTunnelBoundary(
  origin: string,
  options: {
    fetchFn?: FetchFn;
    timeoutMs?: number;
    retryMs?: number;
    initialDelayMs?: number;
    failFastOnDnsError?: boolean;
  } = {},
): Promise<void> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
  if (options.initialDelayMs) await new Promise((resolve) => setTimeout(resolve, options.initialDelayMs));
  const deadline = Date.now() + timeoutMs;
  let lastFailure = "not reachable";
  while (Date.now() < deadline) {
    try {
      const requestTimeoutMs = Math.max(1, Math.min(3_000, deadline - Date.now()));
      const health = await fetchFn(`${origin}/health`, { signal: AbortSignal.timeout(requestTimeoutMs) });
      const healthStatus = health.status;
      await health.body?.cancel().catch(() => {});
      if (healthStatus === 200) {
        const models = await fetchFn(`${origin}/v1/models`, { signal: AbortSignal.timeout(requestTimeoutMs) });
        const modelsStatus = models.status;
        await models.body?.cancel().catch(() => {});
        if (modelsStatus === 401) return;
        lastFailure = `/v1/models returned HTTP ${modelsStatus}`;
      } else {
        lastFailure = `/health returned HTTP ${healthStatus}`;
      }
    } catch (error) {
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      if (options.failFastOnDnsError && code === "ENOTFOUND") {
        throw new AppError("quick tunnel hostname was not published to DNS");
      }
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    const remaining = Math.max(0, deadline - Date.now());
    await new Promise((resolve) => setTimeout(resolve, Math.min(options.retryMs ?? READY_RETRY_MS, remaining)));
  }
  throw new AppError(`quick tunnel did not become reachable within ${timeoutMs}ms: ${lastFailure}`);
}

export class QuickTunnel {
  private process: ReturnType<typeof Bun.spawn> | null = null;
  private stopped = false;
  readonly exited: Promise<number>;
  private resolveExited!: (code: number) => void;

  private constructor(private readonly logger: Logger) {
    this.exited = new Promise((resolve) => { this.resolveExited = resolve; });
  }

  static async startWithUrl(port: number, logger: Logger, executable = "cloudflared"): Promise<{ tunnel: QuickTunnel; url: string }> {
    const tunnel = new QuickTunnel(logger);
    const url = await tunnel.spawn(port, executable);
    return { tunnel, url };
  }

  private async spawn(port: number, executable: string): Promise<string> {
    this.process = Bun.spawn([executable, ...cloudflaredArgs(port)], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    });
    let publishedUrl: string | null = null;
    let registered = false;
    let resolveReady!: (url: string) => void;
    const readyPromise = new Promise<string>((resolve) => { resolveReady = resolve; });
    const maybeReady = () => {
      if (publishedUrl && registered) resolveReady(publishedUrl);
    };
    const onUrl = (url: string) => { publishedUrl = url; maybeReady(); };
    const onRegistered = () => { registered = true; maybeReady(); };
    void consumeOutput(this.process.stdout as ReadableStream<Uint8Array>, onUrl, onRegistered, this.logger);
    void consumeOutput(this.process.stderr as ReadableStream<Uint8Array>, onUrl, onRegistered, this.logger);
    void this.process.exited.then((code) => {
      this.resolveExited(code);
      if (!this.stopped && code !== 0) this.logger.error(`cloudflared exited with code ${code}`);
    });
    try {
      return await Promise.race([
        readyPromise,
        Bun.sleep(START_TIMEOUT_MS).then(() => { throw new AppError("cloudflared did not publish and register a tunnel within 30 seconds"); }),
        this.process.exited.then((code) => { throw new AppError(`cloudflared exited before registering a tunnel (code ${code})`); }),
      ]);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.process || this.stopped) return;
    this.stopped = true;
    this.process.kill("SIGTERM");
    const exited = await Promise.race([this.process.exited.then(() => true), Bun.sleep(STOP_TIMEOUT_MS).then(() => false)]);
    if (!exited) {
      this.process.kill("SIGKILL");
      await this.process.exited;
    }
  }
}

async function consumeOutput(
  stream: ReadableStream<Uint8Array>,
  onUrl: (url: string) => void,
  onRegistered: () => void,
  logger: Logger,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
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
