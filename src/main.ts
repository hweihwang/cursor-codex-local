#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { lstat, truncate } from "node:fs/promises";
import { basename } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { BUILD_ID } from "./build-id.ts";
import { clinePassKeychainServices } from "./clinepass.ts";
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
  DRAIN_TIMEOUT_MS,
  LIFECYCLE_LOCK_PATH,
  MAX_PROXY_LOG_BYTES,
  PROXY_LOG_CHECK_INTERVAL_MS,
  PROXY_LOG_PATH,
} from "./constants.ts";
import { applyCursorConfigurationIfIdle, CursorApiModeFallback } from "./cursor-api-mode.ts";
import { acquireProcessLock } from "./process-lock.ts";
import { existingInstallationId, installationId } from "./installation.ts";
import { Logger } from "./log.ts";
import { runLocalApp } from "./local-app.ts";
import { ProviderConfigStore, type ProvidersConfig } from "./provider-config.ts";
import { runProviderCommand } from "./provider-cli.ts";
import { ProviderRegistry } from "./provider-registry.ts";
import { readCustomApiMode, readRuntimeState, RuntimeHeartbeat, runtimeSnapshotForConfig } from "./runtime.ts";
import { ProxyKeyStore } from "./security/keychain.ts";
import { startServer } from "./server.ts";
import { connectTunnelWithRetry, QuickTunnel, TunnelSupervisor, waitForQuickTunnelBoundary, type StartedTunnel } from "./tunnel.ts";
import { isReasoningEffort, type AppConfig, type JsonObject, type ProviderRuntimeSummary, type ReasoningEffort } from "./types.ts";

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
    if (args[1] === "rotate") {
      await rotateProxyKey();
      return;
    }
    await revokeProxyKey();
    return;
  }
  if (command === "models") {
    if (args.length > 2 || (args.length === 2 && args[1] !== "--json")) throw new Error("usage: cursor-codex-local models [--json]");
    return printModels(args[1] === "--json");
  }
  if (["provider", "credential", "model", "default", "status"].includes(command ?? "")) {
    return runProviderCommand(args);
  }
  if (command === "app") {
    if (args.length !== 1) throw new Error("app accepts no arguments");
    return runLocalApp();
  }
  if (command === "mode") {
    if (args.length !== 2 || (args[1] !== "local" && args[1] !== "builtins")) {
      throw new Error("usage: cursor-codex-local mode local|builtins");
    }
    return setMode(args[1] as "local" | "builtins");
  }
  if (command === "uninstall") {
    const options = parseUninstallArguments(args.slice(1));
    if (!await confirmDestructiveUninstall(options)) {
      process.stdout.write("Uninstall cancelled.\n");
      return;
    }
    return withLifecycleLock(() => runUninstall(options.keepConfig));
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
    nativeWebSearch: false,
    verbose: args.includes("--verbose"),
    deprecatedBehaviorFlags: ["--model", "--effort", "--no-web-search"].filter((flag) => args.includes(flag)),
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
  let registry: ProviderRegistry | null = null;
  let readinessGuard: ReturnType<typeof setInterval> | null = null;
  let readinessRefresh: Promise<void> | null = null;
  let inFlightRequests = 0;
  let automaticCursorSync: Promise<void> | null = null;
  let automaticCursorSyncRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let automaticCursorSyncPending = false;
  let automaticCursorSyncReason = "runtime startup";
  let requestAutomaticCursorSync = (_reason: string): void => {};
  let drainResolver: (() => void) | null = null;
  const waitForDrain = (): Promise<boolean> => {
    if (inFlightRequests === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        drainResolver = null;
        resolve(false);
      }, DRAIN_TIMEOUT_MS);
      drainResolver = () => {
        clearTimeout(timer);
        drainResolver = null;
        resolve(true);
      };
    });
  };
  const shutdown = shutdownSignal();
  let shuttingDown = false;
  try {
    const { keyResult, id } = await preparedIdentity();
    const preparedConfig = await preparedProviderConfiguration(config);
    requestAutomaticCursorSync = (reason: string): void => {
      if (automaticCursorSyncRetryTimer) clearTimeout(automaticCursorSyncRetryTimer);
      automaticCursorSyncRetryTimer = null;
      automaticCursorSyncPending = true;
      automaticCursorSyncReason = reason;
      if (automaticCursorSync || inFlightRequests > 0 || shuttingDown || shutdown.signal.aborted) return;
      automaticCursorSync = (async () => {
        automaticCursorSyncPending = false;
        const rawRuntime = await readRuntimeState();
        if (shuttingDown || shutdown.signal.aborted) return;
        const runtime = runtimeSnapshotForConfig(preparedConfig.config, rawRuntime);
        const result = await applyCursorConfigurationIfIdle(preparedConfig.config, runtime, {
          localMode: await readCustomApiMode(),
          inFlightRequests,
          refreshRuntime: async () => runtimeSnapshotForConfig(preparedConfig.config, await readRuntimeState()),
        });
        if (result === "busy" || result === "unavailable") automaticCursorSyncPending = true;
        if (result === "applied") logger.warn(`Cursor configuration automatically synchronized after ${automaticCursorSyncReason}`);
      })().catch((error) => {
        automaticCursorSyncPending = true;
        logger.warn(`automatic Cursor configuration sync failed: ${errorMessage(error)}`);
      }).finally(() => {
        automaticCursorSync = null;
        if (automaticCursorSyncPending && inFlightRequests === 0 && !shuttingDown && !shutdown.signal.aborted) {
          automaticCursorSyncRetryTimer = setTimeout(() => {
            automaticCursorSyncRetryTimer = null;
            requestAutomaticCursorSync(automaticCursorSyncReason);
          }, 2_000);
          automaticCursorSyncRetryTimer.unref();
        }
      });
    };
    for (const flag of config.deprecatedBehaviorFlags ?? []) {
      logger.warn(preparedConfig.migrated
        ? `${flag} is deprecated; first-run migration created authoritative provider config and the flag will be removed in v0.3.0`
        : `${flag} is deprecated and ignored because config.json is authoritative; it will be removed in v0.3.0`);
    }
    registry = await ProviderRegistry.create(preparedConfig.config, { onWarning: (message) => logger.warn(message) });
    const readyAtStartup = registry.readyCount();
    const instanceNonce = randomUUID();
    cursorApiMode = new CursorApiModeFallback({
      onWarning: (message) => logger.warn(message),
    });
    server = startServer({
      config,
      buildId: BUILD_ID,
      proxyKey: keyResult.key,
      installationId: id,
      instanceNonce,
      registry,
      logger,
      onRateLimits: (snapshot) => {
        if (heartbeat) void heartbeat.rateLimit(snapshot).catch(() => logger.warn("could not persist Codex rate limits"));
      },
      onResponse: (snapshot) => {
        if (heartbeat) void heartbeat.response(snapshot).catch(() => logger.warn("could not persist response telemetry"));
      },
      onInFlightChange: (count) => {
        inFlightRequests = count;
        if (count === 0) {
          drainResolver?.();
          if (automaticCursorSyncPending) requestAutomaticCursorSync(automaticCursorSyncReason);
        }
        if (heartbeat) void heartbeat.inFlightRequests(count).catch(() => logger.warn("could not persist in-flight request count"));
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
    await heartbeat.inFlightRequests(inFlightRequests);
    await heartbeat.providerState(preparedConfig.config.defaultModel, registry.summaries());
    if (shutdown.signal.aborted) return;
    await verifyLocalBoundary(port, keyResult.key, instanceNonce);
    if (shutdown.signal.aborted) return;

    const localBaseUrl = `http://127.0.0.1:${port}/v1`;
    let baseUrl = localBaseUrl;
    let tunnelAvailable = false;
    let cloudflaredPath: string | null | undefined;
    const startTunnel = async (signal?: AbortSignal): Promise<StartedTunnel> => {
      cloudflaredPath ??= await findCloudflared();
      if (!cloudflaredPath) throw new Error("cloudflared was not found; install it with `brew install cloudflared`");
      const started = config.tunnelId && config.tunnelUrl
        ? await QuickTunnel.startNamed(port, config.tunnelId, config.tunnelUrl, logger, cloudflaredPath, signal)
        : await QuickTunnel.startWithUrl(port, logger, cloudflaredPath, signal);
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
    const ensureEndpoint = async (): Promise<string | null> => {
      if (!config.tunnel) return localBaseUrl;
      if (tunnel) return tunnelAvailable ? baseUrl : null;
      const initialTunnel = await connectTunnelWithRetry({
        connect: startTunnel,
        signal: shutdown.signal,
        onUnavailable: async (message) => {
          if (shuttingDown || shutdown.signal.aborted) return;
          logger.error(message);
          await heartbeat?.error(message);
        },
      });
      if (!initialTunnel) return null;
      tunnelAvailable = true;
      baseUrl = `${initialTunnel.url}/v1`;
      tunnel = new TunnelSupervisor(initialTunnel, {
        restart: (signal) => startTunnel(signal),
        check: (url, signal) => waitForQuickTunnelBoundary(url, {
          expectedInstanceNonce: instanceNonce,
          timeoutMs: 10_000,
          retryMs: 1_000,
          signal,
        }),
        onUnavailable: async (message) => {
          tunnelAvailable = false;
          if (shuttingDown || shutdown.signal.aborted) return;
          logger.error(message);
          const errors: unknown[] = [];
          try {
            await cursorApiMode?.setEndpoint(null);
          } catch (error) {
            errors.push(error);
          }
          if ((registry?.readyCount() ?? 0) > 0) {
            try {
              await heartbeat?.error(message);
            } catch (error) {
              errors.push(error);
            }
          }
          if (errors.length === 1) throw errors[0];
          if (errors.length > 1) throw new AggregateError(errors, "tunnel unavailability publication failed");
        },
        onReady: async (url, previousUrl) => {
          if (shuttingDown || shutdown.signal.aborted) return;
          tunnelAvailable = true;
          baseUrl = `${url}/v1`;
          if (url !== previousUrl) logger.warn(`quick-tunnel URL changed; Cursor must use ${url}/v1`);
          else logger.warn("Cloudflare tunnel connection restored");
          if ((registry?.readyCount() ?? 0) === 0) return;
          try {
            await heartbeat?.ready(url);
          } catch (error) {
            const rollbackErrors = await rollbackEndpointPublication(heartbeat, cursorApiMode, false);
            throw combinedError([error, ...rollbackErrors], "tunnel recovery publication failed");
          }
          if (shuttingDown || shutdown.signal.aborted || (registry?.readyCount() ?? 0) === 0 || !tunnelAvailable) {
            const rollbackErrors = await rollbackEndpointPublication(heartbeat, cursorApiMode, false);
            if (rollbackErrors.length > 0) throw combinedError(rollbackErrors, "tunnel recovery rollback failed");
            return;
          }
          try {
            await cursorApiMode?.setEndpoint(baseUrl);
          } catch (error) {
            const rollbackErrors = await rollbackEndpointPublication(heartbeat, cursorApiMode, true);
            throw combinedError([error, ...rollbackErrors], "tunnel recovery publication failed");
          }
          if (shuttingDown || shutdown.signal.aborted || (registry?.readyCount() ?? 0) === 0 || !tunnelAvailable) {
            const rollbackErrors = await rollbackEndpointPublication(heartbeat, cursorApiMode, true);
            if (rollbackErrors.length > 0) throw combinedError(rollbackErrors, "tunnel recovery rollback failed");
          }
          requestAutomaticCursorSync("Cloudflare tunnel recovery");
        },
      });
      return baseUrl;
    };
    const startTunnelMonitor = (): void => {
      if (tunnel) tunnel.start();
    };
    if (readyAtStartup > 0) {
      const endpoint = await ensureEndpoint();
      if (!endpoint) return;
      await heartbeat.ready(config.tunnel ? endpoint.slice(0, -3) : null);
      await cursorApiMode.start(endpoint);
      startTunnelMonitor();
      requestAutomaticCursorSync("runtime startup");
    } else {
      const reasons = registry.summaries().map((provider) => `${provider.name}: ${provider.reason ?? "not ready"}`).join("; ")
        || "no providers are configured";
      await heartbeat.error(`No providers are ready: ${reasons}`);
      await cursorApiMode.start(null);
    }
    let previousReadyCount = readyAtStartup;
    readinessGuard = setInterval(() => {
      if (readinessRefresh || !registry || !heartbeat || !cursorApiMode) return;
      readinessRefresh = (async () => {
        const summaries = await registry!.refreshReadiness();
        if (shuttingDown || shutdown.signal.aborted) return;
        const priorReadyCount = previousReadyCount;
        previousReadyCount = await reconcileReadinessTransition({
          summaries,
          previousReadyCount,
          defaultModel: preparedConfig.config.defaultModel,
          tunnelEnabled: config.tunnel,
          heartbeat: heartbeat!,
          cursorApiMode: cursorApiMode!,
          ensureEndpoint,
          startTunnelMonitor,
          canPublish: () => !shuttingDown
            && !shutdown.signal.aborted
            && registry!.readyCount() > 0
            && (!config.tunnel || tunnelAvailable),
        });
        if (priorReadyCount === 0 && previousReadyCount > 0) requestAutomaticCursorSync("provider recovery");
      })().catch((error) => {
        logger.warn(`provider readiness refresh failed: ${errorMessage(error)}`);
      }).finally(() => {
        readinessRefresh = null;
      });
    }, 2_000);
    readinessGuard.unref();
    const publicModels = ((registry.modelsResponse().data as JsonObject[] | undefined) ?? [])
      .flatMap((model) => typeof model.id === "string" ? [model.id] : []);
    process.stdout.write(
      `${readyAtStartup > 0 ? "Ready" : "Started with no ready providers"}.\n` +
      `Build: ${BUILD_ID}\n` +
      `OpenAI Base URL: ${baseUrl}\n` +
      `API key: stored in macOS Keychain (${keyResult.created ? "created" : "existing"}); copy with \`${cliInvocation()} key copy\`\n` +
      `Models: ${publicModels.join(", ") || "none ready"}\n` +
      `Press Ctrl-C to stop.\n`,
    );
    await shutdown.promise;
  } catch (error) {
    if (shutdown.signal.aborted) return;
    if (heartbeat) await heartbeat.error(error instanceof Error ? error.message : String(error)).catch(() => {});
    await cursorApiMode?.setEndpoint(null);
    throw error;
  } finally {
    shuttingDown = true;
    automaticCursorSyncPending = false;
    if (automaticCursorSyncRetryTimer) clearTimeout(automaticCursorSyncRetryTimer);
    automaticCursorSyncRetryTimer = null;
    if (readinessGuard) clearInterval(readinessGuard);
    if (readinessRefresh) await (readinessRefresh as Promise<void>).catch(() => {});
    if (automaticCursorSync) await (automaticCursorSync as Promise<void>).catch(() => {});
    try {
      await shutdownRuntime({ heartbeat, cursorApiMode, server, waitForDrain, tunnel, registry });
    } finally {
      clearInterval(logGuard);
      try {
        await releaseLock();
      } finally {
        shutdown.dispose();
      }
    }
  }
}

export async function reconcileReadinessTransition(options: {
  summaries: ProviderRuntimeSummary[];
  previousReadyCount: number;
  defaultModel: string | null;
  tunnelEnabled: boolean;
  heartbeat: Pick<RuntimeHeartbeat, "providerState" | "error" | "ready">;
  cursorApiMode: Pick<CursorApiModeFallback, "setEndpoint">;
  ensureEndpoint: () => Promise<string | null>;
  startTunnelMonitor: () => void;
  canPublish?: () => boolean;
}): Promise<number> {
  const readyCount = options.summaries.filter((provider) => provider.ready).length;
  if (readyCount === 0 && options.previousReadyCount > 0) {
    const errors: unknown[] = [];
    for (const action of [
      () => options.heartbeat.providerState(options.defaultModel, options.summaries, false),
      () => options.heartbeat.error("No providers are ready"),
      () => options.cursorApiMode.setEndpoint(null),
    ]) {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "provider unavailability publication failed");
    return readyCount;
  }
  await options.heartbeat.providerState(options.defaultModel, options.summaries, false);
  if (readyCount === options.previousReadyCount || options.previousReadyCount > 0) return readyCount;
  const canPublish = options.canPublish ?? (() => true);
  if (!canPublish()) return options.previousReadyCount;
  const endpoint = await options.ensureEndpoint();
  if (!endpoint || !canPublish()) return options.previousReadyCount;
  try {
    await options.heartbeat.ready(options.tunnelEnabled ? endpoint.slice(0, -3) : null);
  } catch (error) {
    const rollbackErrors = await rollbackEndpointPublication(options.heartbeat, options.cursorApiMode, false);
    throw combinedError([error, ...rollbackErrors], "provider recovery publication failed");
  }
  if (!canPublish()) {
    const rollbackErrors = await rollbackEndpointPublication(options.heartbeat, options.cursorApiMode, false);
    if (rollbackErrors.length > 0) throw combinedError(rollbackErrors, "provider recovery rollback failed");
    return options.previousReadyCount;
  }
  try {
    await options.cursorApiMode.setEndpoint(endpoint);
  } catch (error) {
    const rollbackErrors = await rollbackEndpointPublication(options.heartbeat, options.cursorApiMode, true);
    throw combinedError([error, ...rollbackErrors], "provider recovery publication failed");
  }
  if (!canPublish()) {
    const rollbackErrors = await rollbackEndpointPublication(options.heartbeat, options.cursorApiMode, true);
    if (rollbackErrors.length > 0) throw combinedError(rollbackErrors, "provider recovery rollback failed");
    return options.previousReadyCount;
  }
  try {
    options.startTunnelMonitor();
  } catch (error) {
    const rollbackErrors = await rollbackEndpointPublication(options.heartbeat, options.cursorApiMode, true);
    throw combinedError([error, ...rollbackErrors], "provider recovery publication failed");
  }
  return readyCount;
}

async function rollbackEndpointPublication(
  heartbeat: Pick<RuntimeHeartbeat, "error"> | null,
  cursorApiMode: Pick<CursorApiModeFallback, "setEndpoint"> | null,
  clearEndpoint: boolean,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  if (clearEndpoint && cursorApiMode) {
    try {
      await cursorApiMode.setEndpoint(null);
    } catch (error) {
      errors.push(error);
    }
  }
  if (heartbeat) {
    try {
      await heartbeat.error("Provider endpoint publication was cancelled");
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

export async function shutdownRuntime(options: {
  heartbeat: Pick<RuntimeHeartbeat, "draining" | "stop"> | null;
  cursorApiMode: Pick<CursorApiModeFallback, "setEndpoint" | "stop"> | null;
  server: Pick<ReturnType<typeof Bun.serve>, "stop"> | null;
  waitForDrain: () => Promise<boolean>;
  tunnel: Pick<TunnelSupervisor, "quiesce" | "stop"> | null;
  registry: Pick<ProviderRegistry, "close"> | null;
}): Promise<void> {
  const { heartbeat, cursorApiMode, server, waitForDrain, tunnel, registry } = options;
  const errors: unknown[] = [];
  const attempt = async (action: () => void | Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  };
  if (tunnel) await attempt(() => tunnel.quiesce());
  if (heartbeat && server) await attempt(() => heartbeat.draining());
  if (cursorApiMode) await attempt(() => cursorApiMode.setEndpoint(null));
  if (server) await attempt(() => stopServerGracefully(server, waitForDrain));
  if (tunnel) await attempt(() => tunnel.stop());
  if (registry) await attempt(() => registry.close());
  if (cursorApiMode) await attempt(() => cursorApiMode.stop());
  if (heartbeat) await attempt(() => heartbeat.stop());
  if (errors.length > 0) throw combinedError(errors, "runtime shutdown failed");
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
  process.stdout.write(`cursor-codex-local\n\nCommands:\n  setup [--no-tunnel]\n  uninstall [--keep-config] [--yes]\n  version [--json]\n  models [--json]\n  status [--json]\n  provider add|list|edit|remove|test\n  credential set|remove\n  model add|edit|remove\n  default set\n  app\n  key copy|rotate|revoke\n  mode local|builtins\n\nRun options:\n  --port <port>\n  --no-tunnel\n  --tunnel-id <cloudflare-uuid> --tunnel-url <https-origin>\n  --verbose\n\nDeprecated for v0.2.0 compatibility only:\n  --model <alias>\n  --effort <level>\n  --no-web-search\n`);
}

export interface UninstallArguments {
  keepConfig: boolean;
  yes: boolean;
}

export function parseUninstallArguments(args: readonly string[]): UninstallArguments {
  const allowed = new Set(["--keep-config", "--yes"]);
  const seen = new Set<string>();
  for (const argument of args) {
    if (!allowed.has(argument)) throw new Error(`unknown uninstall option: ${argument}`);
    if (seen.has(argument)) throw new Error(`duplicate option: ${argument}`);
    seen.add(argument);
  }
  return { keepConfig: seen.has("--keep-config"), yes: seen.has("--yes") };
}

export async function confirmDestructiveUninstall(
  options: UninstallArguments,
  dependencies: {
    interactive?: boolean;
    question?: (prompt: string) => Promise<string>;
  } = {},
): Promise<boolean> {
  if (options.keepConfig || options.yes) return true;
  const interactive = dependencies.interactive ?? (stdin.isTTY === true && stdout.isTTY === true);
  if (!interactive) {
    throw new Error("default uninstall removes project-owned provider credentials; rerun with --yes or use --keep-config");
  }
  if (dependencies.question) {
    return (await dependencies.question("Type uninstall to continue: ")).trim() === "uninstall";
  }
  const readline = createInterface({ input: stdin, output: stdout });
  try {
    process.stdout.write("This permanently removes provider config and project-owned provider credentials.\n");
    return (await readline.question("Type uninstall to continue: ")).trim() === "uninstall";
  } finally {
    readline.close();
  }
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

async function preparedProviderConfiguration(config: AppConfig): Promise<{ config: ProvidersConfig; migrated: boolean }> {
  const store = new ProviderConfigStore();
  const existing = await store.read();
  if (existing) return { config: existing, migrated: false };
  const release = await acquireProcessLock(LIFECYCLE_LOCK_PATH);
  try {
    const underLock = await store.read();
    if (underLock) return { config: underLock, migrated: false };
    const migrated = await store.readOrMigrate({
      ...(config.defaultModel ? { legacyCodexModel: config.defaultModel } : {}),
      ...(config.defaultReasoningEffort ? { legacyCodexEffort: config.defaultReasoningEffort } : {}),
      readLegacyClinePassCredential: async (slot) => {
        const service = clinePassKeychainServices()[slot - 1];
        return service ? new ProxyKeyStore({ service }).get() : null;
      },
    });
    return { config: migrated, migrated: true };
  } finally {
    await release();
  }
}

export async function stopServerGracefully(
  server: Pick<ReturnType<typeof Bun.serve>, "stop">,
  waitForDrain: () => Promise<boolean>,
): Promise<void> {
  const graceful = Promise.resolve(server.stop(false));
  if (await waitForDrain()) {
    await graceful;
    return;
  }
  await server.stop(true);
  await graceful.catch(() => {});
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

function combinedError(errors: readonly unknown[], message: string): unknown {
  return errors.length === 1 ? errors[0] : new AggregateError(errors, message);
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
