#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { lstat, truncate } from "node:fs/promises";
import { basename } from "node:path";
import { CodexAuth } from "./auth/codex-auth.ts";
import { BUILD_ID } from "./build-id.ts";
import { CLINEPASS_MODELS, ClinePassClient, ClinePassPool, discoverClinePassKeys } from "./clinepass.ts";
import {
  copyProxyKey,
  findCloudflared,
  printModels,
  revokeProxyKey,
  rotateProxyKey,
  runSetup,
  runUninstall,
  setMode,
} from "./commands.ts";
import {
  APP_NAME,
  APP_VERSION,
  CLINEPASS_KEYCHAIN_SERVICE,
  LIFECYCLE_LOCK_PATH,
  MAX_PROXY_LOG_BYTES,
  PROXY_LOG_CHECK_INTERVAL_MS,
  PROXY_LOG_PATH,
} from "./constants.ts";
import { CursorApiModeFallback } from "./cursor-api-mode.ts";
import { acquireProcessLock } from "./process-lock.ts";
import { existingInstallationId, installationId } from "./installation.ts";
import { Logger } from "./log.ts";
import {
  loadModels,
  MAX_MODEL_PUBLIC_ID,
  MAX_MODEL_REASONING_EFFORT,
  modelVariants,
  resolvePublishedModelVariant,
} from "./models.ts";
import { RuntimeHeartbeat } from "./runtime.ts";
import { ProxyKeyStore } from "./security/keychain.ts";
import { startServer } from "./server.ts";
import { connectTunnelWithRetry, QuickTunnel, TunnelSupervisor, waitForQuickTunnelBoundary, type StartedTunnel } from "./tunnel.ts";
import { isReasoningEffort, type AppConfig, type ReasoningEffort } from "./types.ts";
import { CodexUpstream } from "./upstream.ts";

export async function main(args: string[]): Promise<void> {
  const command = args[0];
  if (command === "setup") {
    if (args.length > 2 || (args.length === 2 && args[1] !== "--no-tunnel")) throw new Error("usage: cursor-codex-local setup [--no-tunnel]");
    return withLifecycleLock(() => runSetup({ tunnel: args[1] !== "--no-tunnel" }).then(() => {}));
  }
  if (command === "key") {
    if (args.length !== 2 || !["copy", "rotate", "revoke"].includes(args[1]!)) {
      throw new Error("usage: cursor-codex-local key copy|rotate|revoke");
    }
    if (args[1] === "copy") return copyProxyKey();
    if (args[1] === "rotate") return withLifecycleLock(rotateProxyKey);
    return withLifecycleLock(revokeProxyKey);
  }
  if (command === "models") {
    if (args.length !== 1) throw new Error("models accepts no arguments");
    return printModels();
  }
  if (command === "mode") {
    if (args.length !== 2 || (args[1] !== "local" && args[1] !== "builtins")) {
      throw new Error("usage: cursor-codex-local mode local|builtins");
    }
    return withLifecycleLock(() => setMode(args[1] as "local" | "builtins"));
  }
  if (command === "uninstall") {
    if (args.length !== 1) throw new Error("uninstall accepts no arguments");
    return withLifecycleLock(runUninstall);
  }
  if (command === "version") return printVersion(args.slice(1));
  if (command === "help" || command === "--help" || command === "-h") {
    if (args.length !== 1) throw new Error(`${command} accepts no arguments`);
    return printHelp();
  }
  if (command && !command.startsWith("-")) throw new Error(`unknown command: ${command}`);
  await run(parseConfig(args));
}

export function parseConfig(args: string[]): AppConfig {
  const valueFlags = new Set(["--port", "--model", "--effort", "--tunnel-id", "--tunnel-url"]);
  const booleanFlags = new Set(["--no-tunnel", "--no-web-search", "--verbose"]);
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (seen.has(argument)) throw new Error(`duplicate option: ${argument}`);
    seen.add(argument);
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
  const portValue = value("--port") ?? "0";
  if (!/^\d+$/.test(portValue)) throw new Error("--port must use integer syntax between 0 and 65535");
  const port = Number(portValue);
  if (!Number.isSafeInteger(port) || port > 65535) throw new Error("--port must use integer syntax between 0 and 65535");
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
    nativeWebSearch: !args.includes("--no-web-search"),
    verbose: args.includes("--verbose"),
  };
}

async function run(config: AppConfig): Promise<void> {
  if (process.platform !== "darwin") throw new Error("cursor-codex-local currently supports macOS only");
  const releaseLock = await acquireProcessLock();
  const logger = new Logger(config.verbose);
  await enforceProxyLogLimit().catch((error) => logger.warn(`could not cap proxy.log: ${errorMessage(error)}`));
  const logGuard = setInterval(() => {
    void enforceProxyLogLimit().catch((error) => logger.warn(`could not cap proxy.log: ${errorMessage(error)}`));
  }, PROXY_LOG_CHECK_INTERVAL_MS);
  logGuard.unref();
  let server: ReturnType<typeof Bun.serve> | null = null;
  let heartbeat: RuntimeHeartbeat | null = null;
  let cursorApiMode: CursorApiModeFallback | null = null;
  let tunnel: TunnelSupervisor | null = null;
  let upstream: CodexUpstream | null = null;
  const shutdown = shutdownSignal();
  try {
    const [{ keyResult, id }, authSnapshot, models] = await Promise.all([
      preparedIdentity(),
      new CodexAuth().snapshot(),
      loadModels(),
    ]);
    void authSnapshot;
    const publishedModel = modelVariants(models)[0];
    if (!publishedModel) {
      throw new Error(`${MAX_MODEL_PUBLIC_ID} is unavailable in the Codex model cache`);
    }
    if (config.defaultModel && !resolvePublishedModelVariant(config.defaultModel, models)) {
      throw new Error(`--model must resolve to ${MAX_MODEL_PUBLIC_ID}`);
    }
    if (config.defaultReasoningEffort && config.defaultReasoningEffort !== MAX_MODEL_REASONING_EFFORT) {
      throw new Error(`--effort must be ${MAX_MODEL_REASONING_EFFORT}`);
    }
    config.defaultModel = publishedModel.publicId;
    config.defaultReasoningEffort = MAX_MODEL_REASONING_EFFORT;
    const clinePassKeys = await discoverClinePassKeys((service) => new ProxyKeyStore({ service }).get());
    let clinePass: ClinePassClient | null = null;
    if (clinePassKeys.length > 0) {
      try {
        clinePass = new ClinePassClient({
          pool: new ClinePassPool(clinePassKeys),
          onFailover: (message) => logger.warn(message),
        });
        logger.info(`ClinePass pool: ${clinePassKeys.length} API key${clinePassKeys.length === 1 ? "" : "s"} from macOS Keychain`);
      } catch (error) {
        logger.warn(`ClinePass models unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      logger.warn(`ClinePass models unavailable: ${CLINEPASS_KEYCHAIN_SERVICE} was not found in macOS Keychain`);
    }
    const instanceNonce = randomUUID();
    const auth = new CodexAuth();
    upstream = new CodexUpstream(auth);
    cursorApiMode = new CursorApiModeFallback({
      onWarning: (message) => logger.warn(message),
    });
    server = startServer({
      config,
      buildId: BUILD_ID,
      proxyKey: keyResult.key,
      installationId: id,
      instanceNonce,
      models,
      upstream,
      clinePass,
      logger,
      onRateLimits: (snapshot) => {
        if (heartbeat) void heartbeat.rateLimit(snapshot).catch(() => logger.warn("could not persist Codex rate limits"));
      },
      onResponse: (snapshot) => {
        if (heartbeat) void heartbeat.response(snapshot).catch(() => logger.warn("could not persist Codex response telemetry"));
      },
    });
    const port = server.port;
    if (typeof port !== "number") throw new Error("local proxy did not bind a TCP port");
    heartbeat = new RuntimeHeartbeat(port, {
      onBuildMismatch: (running, available) => {
        logger.warn(`build ${running.slice(0, 12)} replaced by ${available.slice(0, 12)}; restarting`);
        shutdown.request();
      },
    });
    await heartbeat.start();
    if (shutdown.signal.aborted) return;
    await verifyLocalBoundary(port, keyResult.key, instanceNonce);
    if (shutdown.signal.aborted) return;

    let baseUrl = `http://127.0.0.1:${port}/v1`;
    if (config.tunnel) {
      const cloudflared = await findCloudflared();
      if (!cloudflared) throw new Error("cloudflared was not found; install it with `brew install cloudflared`");
      const startTunnel = async (signal?: AbortSignal): Promise<StartedTunnel> => {
        const started = config.tunnelId && config.tunnelUrl
          ? await QuickTunnel.startNamed(port, config.tunnelId, config.tunnelUrl, logger, cloudflared, signal)
          : await QuickTunnel.startWithUrl(port, logger, cloudflared, signal);
        try {
          // Cloudflare may announce the URL before publishing its DNS record. Avoid an
          // immediate NXDOMAIN lookup, which some runtimes cache for the whole retry window.
          await waitForQuickTunnelBoundary(started.url, {
            expectedInstanceNonce: instanceNonce,
            timeoutMs: 60_000,
            initialDelayMs: 5_000,
            signal,
          });
          return started;
        } catch (error) {
          await started.tunnel.stop();
          throw error;
        }
      };
      const initialTunnel = await connectTunnelWithRetry({
        connect: startTunnel,
        signal: shutdown.signal,
        onUnavailable: async (message) => {
          logger.error(message);
          await heartbeat?.error(message);
        },
      });
      if (!initialTunnel) return;
      baseUrl = `${initialTunnel.url}/v1`;
      tunnel = new TunnelSupervisor(initialTunnel, {
        restart: (signal) => startTunnel(signal),
        onUnavailable: async (message) => {
          logger.error(message);
          await heartbeat?.error(message);
          await cursorApiMode?.setEndpoint(null);
        },
        onReady: async (url, previousUrl) => {
          if (url !== previousUrl) logger.warn(`quick-tunnel URL changed; Cursor must use ${url}/v1`);
          else logger.warn("Cloudflare tunnel connection restored");
          await heartbeat?.ready(url);
          await cursorApiMode?.setEndpoint(`${url}/v1`);
        },
      });
    }
    await heartbeat.ready(config.tunnel ? baseUrl.slice(0, -3) : null);
    await cursorApiMode.start(baseUrl);
    tunnel?.start();
    process.stdout.write(
      `Ready.\n` +
      `Build: ${BUILD_ID}\n` +
      `OpenAI Base URL: ${baseUrl}\n` +
      `API key: stored in macOS Keychain (${keyResult.created ? "created" : "existing"}); copy with \`${cliInvocation()} key copy\`\n` +
      `Models: ${[
        ...modelVariants(models).map((variant) => variant.publicId),
        ...(clinePass ? CLINEPASS_MODELS.map((model) => model.publicId) : []),
      ].join(", ")}\n` +
      `Press Ctrl-C to stop.\n`,
    );
    await shutdown.promise;
  } catch (error) {
    if (shutdown.signal.aborted) return;
    if (heartbeat) await heartbeat.error(error instanceof Error ? error.message : String(error)).catch(() => {});
    await cursorApiMode?.setEndpoint(null);
    throw error;
  } finally {
    if (tunnel) await tunnel.stop();
    if (cursorApiMode) await cursorApiMode.stop();
    server?.stop(true);
    upstream?.close();
    if (heartbeat) await heartbeat.stop();
    clearInterval(logGuard);
    await releaseLock();
    shutdown.dispose();
  }
}

async function verifyLocalBoundary(port: number, key: string, instanceNonce: string): Promise<void> {
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  const healthBody = await health.json().catch(() => null) as Record<string, unknown> | null;
  if (
    !health.ok
    || healthBody?.status !== "ok"
    || healthBody.instance_nonce !== instanceNonce
    || healthBody.build_id !== BUILD_ID
  ) {
    throw new Error("local proxy health check reached the wrong process");
  }
  const rejected = await fetch(`http://127.0.0.1:${port}/v1/models`);
  await rejected.body?.cancel().catch(() => {});
  if (rejected.status !== 401) throw new Error("local proxy accepted an unauthenticated model request");
  const accepted = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
  await accepted.body?.cancel().catch(() => {});
  if (!accepted.ok) throw new Error("local proxy rejected its configured key");
}

function shutdownSignal(): {
  signal: AbortSignal;
  promise: Promise<void>;
  request: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  const request = () => {
    if (controller.signal.aborted) return;
    controller.abort(new Error("shutdown requested"));
    resolve();
  };
  process.once("SIGINT", request);
  process.once("SIGTERM", request);
  return {
    signal: controller.signal,
    promise,
    request,
    dispose: () => {
      process.removeListener("SIGINT", request);
      process.removeListener("SIGTERM", request);
    },
  };
}

function printHelp(): void {
  process.stdout.write(`cursor-codex-local\n\nCommands:\n  setup [--no-tunnel]\n  uninstall\n  version [--json]\n  models\n  key copy|rotate|revoke\n  mode local|builtins\n\nRun options:\n  --port <port>\n  --no-tunnel\n  --no-web-search\n  --tunnel-id <cloudflare-uuid> --tunnel-url <https-origin>\n  --model <${MAX_MODEL_PUBLIC_ID} alias>\n  --effort <${MAX_MODEL_REASONING_EFFORT}>\n  --verbose\n`);
}

function printVersion(args: string[]): void {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) throw new Error("version accepts at most one --json argument");
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ version: APP_VERSION, buildId: BUILD_ID })}\n`);
    return;
  }
  process.stdout.write(`cursor-codex-local ${APP_VERSION} (${BUILD_ID})\n`);
}

async function withLifecycleLock(action: () => Promise<void>): Promise<void> {
  const release = await acquireProcessLock(LIFECYCLE_LOCK_PATH);
  try {
    await action();
  } finally {
    await release();
  }
}

async function preparedIdentity(): Promise<{
  keyResult: { key: string; created: boolean };
  id: string;
}> {
  const store = new ProxyKeyStore();
  const [key, id] = await Promise.all([store.get(), existingInstallationId()]);
  if (key && id) return { keyResult: { key, created: false }, id };
  const release = await acquireProcessLock(LIFECYCLE_LOCK_PATH);
  try {
    const [keyResult, preparedId] = await Promise.all([store.getOrCreate(), installationId()]);
    return { keyResult, id: preparedId };
  } finally {
    await release();
  }
}

async function enforceProxyLogLimit(): Promise<void> {
  let info;
  try {
    info = await lstat(PROXY_LOG_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("proxy.log is not a regular file");
  if (info.size > MAX_PROXY_LOG_BYTES) await truncate(PROXY_LOG_PATH, 0);
}

function cliInvocation(): string {
  return basename(process.execPath) === APP_NAME ? process.execPath : "bun run src/main.ts";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tunnelOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("--tunnel-url must be an HTTPS origin without credentials, path, query, or fragment");
  }
  return url.origin;
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`cursor-codex-local: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
