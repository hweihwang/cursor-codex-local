#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { CodexAuth } from "./auth/codex-auth.ts";
import { copyProxyKey, findCloudflared, printModels, runSetup, setMode } from "./commands.ts";
import { acquireProcessLock } from "./process-lock.ts";
import { installationId } from "./installation.ts";
import { Logger } from "./log.ts";
import { loadModels, modelVariants } from "./models.ts";
import { RuntimeHeartbeat } from "./runtime.ts";
import { ProxyKeyStore } from "./security/keychain.ts";
import { startServer } from "./server.ts";
import { QuickTunnel, TunnelSupervisor, waitForQuickTunnelBoundary, type StartedTunnel } from "./tunnel.ts";
import { isReasoningEffort, type AppConfig, type ReasoningEffort } from "./types.ts";
import { CodexUpstream } from "./upstream.ts";

const QUICK_TUNNEL_ATTEMPTS = 3;

async function main(args: string[]): Promise<void> {
  const command = args[0];
  if (command === "setup") return runSetup();
  if (command === "key" && args[1] === "copy") return copyProxyKey();
  if (command === "models") return printModels();
  if (command === "mode" && (args[1] === "local" || args[1] === "builtins")) return setMode(args[1]);
  if (command === "help" || command === "--help" || command === "-h") return printHelp();
  if (command && !command.startsWith("-")) throw new Error(`unknown command: ${command}`);
  await run(parseConfig(args));
}

function parseConfig(args: string[]): AppConfig {
  const valueFlags = new Set(["--port", "--model", "--effort", "--tunnel-id", "--tunnel-url"]);
  const booleanFlags = new Set(["--no-tunnel", "--verbose"]);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (booleanFlags.has(argument)) continue;
    if (!valueFlags.has(argument)) throw new Error(`unknown option: ${argument}`);
    const next = args[index + 1];
    if (!next || next.startsWith("--")) throw new Error(`${argument} requires a value`);
    index += 1;
  }
  const value = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const port = Number.parseInt(value("--port") ?? "0", 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be between 0 and 65535");
  const effort = value("--effort") as ReasoningEffort | undefined;
  if (effort && !isReasoningEffort(effort)) throw new Error("invalid --effort");
  const tunnelId = value("--tunnel-id") ?? process.env.CURSOR_CODEX_LOCAL_TUNNEL_ID ?? null;
  const tunnelUrlValue = value("--tunnel-url") ?? process.env.CURSOR_CODEX_LOCAL_TUNNEL_URL ?? null;
  if ((tunnelId === null) !== (tunnelUrlValue === null)) throw new Error("--tunnel-id and --tunnel-url must be provided together");
  if (args.includes("--no-tunnel") && tunnelId) throw new Error("--no-tunnel cannot be combined with a named tunnel");
  if (tunnelId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tunnelId)) {
    throw new Error("--tunnel-id must be a Cloudflare tunnel UUID");
  }
  const tunnelUrl = tunnelUrlValue ? tunnelOrigin(tunnelUrlValue) : null;
  return {
    host: "127.0.0.1",
    port,
    tunnel: !args.includes("--no-tunnel"),
    tunnelId,
    tunnelUrl,
    defaultModel: value("--model") ?? "",
    defaultReasoningEffort: effort ?? null,
    verbose: args.includes("--verbose"),
  };
}

async function run(config: AppConfig): Promise<void> {
  if (process.platform !== "darwin") throw new Error("cursor-codex-local currently supports macOS only");
  const releaseLock = await acquireProcessLock();
  const logger = new Logger(config.verbose);
  let server: ReturnType<typeof Bun.serve> | null = null;
  let heartbeat: RuntimeHeartbeat | null = null;
  let tunnel: TunnelSupervisor | null = null;
  let upstream: CodexUpstream | null = null;
  try {
    const [authSnapshot, keyResult, id, models] = await Promise.all([
      new CodexAuth().snapshot(),
      new ProxyKeyStore().getOrCreate(),
      installationId(),
      loadModels(),
    ]);
    void authSnapshot;
    if (!config.defaultModel) config.defaultModel = models[0]?.publicId ?? "ccl-gpt-5.5";
    const instanceNonce = randomUUID();
    const auth = new CodexAuth();
    upstream = new CodexUpstream(auth);
    server = startServer({
      config,
      proxyKey: keyResult.key,
      installationId: id,
      instanceNonce,
      models,
      upstream,
      logger,
    });
    const port = server.port;
    if (typeof port !== "number") throw new Error("local proxy did not bind a TCP port");
    heartbeat = new RuntimeHeartbeat(port);
    await heartbeat.start();
    await verifyLocalBoundary(port, keyResult.key, instanceNonce);

    let baseUrl = `http://127.0.0.1:${port}/v1`;
    if (config.tunnel) {
      const cloudflared = await findCloudflared();
      if (!cloudflared) throw new Error("cloudflared was not found; install it with `brew install cloudflared`");
      let tunnelOrigin: string | null = null;
      let initialTunnel: StartedTunnel | null = null;
      const startTunnel = async (signal?: AbortSignal): Promise<StartedTunnel> => {
        const started = config.tunnelId && config.tunnelUrl
          ? await QuickTunnel.startNamed(port, config.tunnelId, config.tunnelUrl, logger, cloudflared, signal)
          : await QuickTunnel.startWithUrl(port, logger, cloudflared, signal);
        try {
          // Cloudflare may announce the URL before publishing its DNS record. Avoid an
          // immediate NXDOMAIN lookup, which some runtimes cache for the whole retry window.
          await waitForQuickTunnelBoundary(started.url, {
            expectedInstanceNonce: instanceNonce,
            timeoutMs: 15_000,
            initialDelayMs: 5_000,
            signal,
          });
          return started;
        } catch (error) {
          await started.tunnel.stop();
          throw error;
        }
      };
      for (let attempt = 1; attempt <= QUICK_TUNNEL_ATTEMPTS; attempt += 1) {
        try {
          if (!config.tunnelId && attempt > 1) await Bun.sleep((attempt - 1) * 15_000);
          const started = await startTunnel();
          tunnelOrigin = started.url;
          initialTunnel = started;
          break;
        } catch (error) {
          if (attempt === QUICK_TUNNEL_ATTEMPTS) throw error;
          logger.warn(`Cloudflare tunnel was not reachable; retrying (${attempt}/${QUICK_TUNNEL_ATTEMPTS})`);
        }
      }
      if (!tunnelOrigin || !initialTunnel) throw new Error("Cloudflare tunnel startup failed");
      baseUrl = `${tunnelOrigin}/v1`;
      tunnel = new TunnelSupervisor(initialTunnel, {
        restart: (signal) => startTunnel(signal),
        onUnavailable: async (message) => {
          logger.error(message);
          await heartbeat?.error(message);
        },
        onReady: async (url, previousUrl) => {
          if (url !== previousUrl) logger.warn(`quick-tunnel URL changed; Cursor must use ${url}/v1`);
          else logger.warn("Cloudflare tunnel connection restored");
          await heartbeat?.ready(url);
        },
      });
    }
    await heartbeat.ready(config.tunnel ? baseUrl.slice(0, -3) : null);
    tunnel?.start();
    process.stdout.write(
      `Ready.\n` +
      `OpenAI Base URL: ${baseUrl}\n` +
      `API key: stored in macOS Keychain (${keyResult.created ? "created" : "existing"}); copy with \`cursor-codex-local key copy\`\n` +
      `Models: ${modelVariants(models).map((variant) => variant.publicId).join(", ")}\n` +
      `Press Ctrl-C to stop.\n`,
    );
    await waitForSignal();
  } catch (error) {
    if (heartbeat) await heartbeat.error(error instanceof Error ? error.message : String(error)).catch(() => {});
    throw error;
  } finally {
    if (tunnel) await tunnel.stop();
    server?.stop(true);
    upstream?.close();
    if (heartbeat) await heartbeat.stop();
    await releaseLock();
  }
}

async function verifyLocalBoundary(port: number, key: string, instanceNonce: string): Promise<void> {
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  const healthBody = await health.json().catch(() => null) as Record<string, unknown> | null;
  if (!health.ok || healthBody?.status !== "ok" || healthBody.instance_nonce !== instanceNonce) {
    throw new Error("local proxy health check reached the wrong process");
  }
  const rejected = await fetch(`http://127.0.0.1:${port}/v1/models`);
  await rejected.body?.cancel().catch(() => {});
  if (rejected.status !== 401) throw new Error("local proxy accepted an unauthenticated model request");
  const accepted = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
  await accepted.body?.cancel().catch(() => {});
  if (!accepted.ok) throw new Error("local proxy rejected its configured key");
}

function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
}

function printHelp(): void {
  process.stdout.write(`cursor-codex-local\n\nCommands:\n  setup\n  models\n  key copy\n  mode local|builtins\n\nRun options:\n  --port <port>\n  --no-tunnel\n  --tunnel-id <cloudflare-uuid> --tunnel-url <https-origin>\n  --model <alias>\n  --effort <model-supported level>\n  --verbose\n`);
}

function tunnelOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("--tunnel-url must be an HTTPS origin without credentials, path, query, or fragment");
  }
  return url.origin;
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`cursor-codex-local: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
