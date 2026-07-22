#!/usr/bin/env bun
import { CodexAuth } from "./auth/codex-auth.ts";
import { copyProxyKey, findCloudflared, printModels, runSetup, setMode } from "./commands.ts";
import { acquireProcessLock } from "./process-lock.ts";
import { installationId } from "./installation.ts";
import { Logger } from "./log.ts";
import { loadModels } from "./models.ts";
import { RuntimeHeartbeat } from "./runtime.ts";
import { ProxyKeyStore } from "./security/keychain.ts";
import { startServer } from "./server.ts";
import { QuickTunnel, waitForQuickTunnelBoundary } from "./tunnel.ts";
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
  const valueFlags = new Set(["--port", "--model", "--effort"]);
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
  return {
    host: "127.0.0.1",
    port,
    tunnel: !args.includes("--no-tunnel"),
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
  let tunnel: QuickTunnel | null = null;
  let shuttingDown = false;
  try {
    const [authSnapshot, keyResult, id, models] = await Promise.all([
      new CodexAuth().snapshot(),
      new ProxyKeyStore().getOrCreate(),
      installationId(),
      loadModels(),
    ]);
    void authSnapshot;
    if (!config.defaultModel) config.defaultModel = models[0]?.publicId ?? "ccl-gpt-5.5";
    const auth = new CodexAuth();
    server = startServer({
      config,
      proxyKey: keyResult.key,
      installationId: id,
      models,
      upstream: new CodexUpstream(auth),
      logger,
    });
    const port = server.port;
    if (typeof port !== "number") throw new Error("local proxy did not bind a TCP port");
    heartbeat = new RuntimeHeartbeat(port);
    await heartbeat.start();
    await verifyLocalBoundary(port, keyResult.key);

    let baseUrl = `http://127.0.0.1:${port}/v1`;
    if (config.tunnel) {
      const cloudflared = await findCloudflared();
      if (!cloudflared) throw new Error("cloudflared was not found; install it with `brew install cloudflared`");
      let tunnelOrigin: string | null = null;
      for (let attempt = 1; attempt <= QUICK_TUNNEL_ATTEMPTS; attempt += 1) {
        const started = await QuickTunnel.startWithUrl(port, logger, cloudflared);
        tunnel = started.tunnel;
        try {
          await waitForQuickTunnelBoundary(started.url, {
            initialDelayMs: (attempt - 1) * 15_000,
            timeoutMs: 15_000,
            failFastOnDnsError: true,
          });
          tunnelOrigin = started.url;
          break;
        } catch (error) {
          await tunnel.stop();
          tunnel = null;
          if (attempt === QUICK_TUNNEL_ATTEMPTS) throw error;
          logger.warn(`quick tunnel was not reachable; retrying (${attempt}/${QUICK_TUNNEL_ATTEMPTS})`);
        }
      }
      if (!tunnelOrigin || !tunnel) throw new Error("quick tunnel startup failed");
      baseUrl = `${tunnelOrigin}/v1`;
      void tunnel.exited.then((code) => {
        if (!shuttingDown) {
          logger.error(`tunnel stopped unexpectedly (code ${code})`);
          process.kill(process.pid, "SIGTERM");
        }
      });
    }
    await heartbeat.ready(config.tunnel ? baseUrl.slice(0, -3) : null);
    process.stdout.write(
      `Ready.\n` +
      `OpenAI Base URL: ${baseUrl}\n` +
      `API key: stored in macOS Keychain (${keyResult.created ? "created" : "existing"}); copy with \`cursor-codex-local key copy\`\n` +
      `Models: ${models.map((model) => model.publicId).join(", ")}\n` +
      `Press Ctrl-C to stop.\n`,
    );
    await waitForSignal();
  } catch (error) {
    if (heartbeat) await heartbeat.error(error instanceof Error ? error.message : String(error)).catch(() => {});
    throw error;
  } finally {
    shuttingDown = true;
    if (tunnel) await tunnel.stop();
    server?.stop(true);
    if (heartbeat) await heartbeat.stop();
    await releaseLock();
  }
}

async function verifyLocalBoundary(port: number, key: string): Promise<void> {
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  if (!health.ok) throw new Error("local proxy health check failed");
  const rejected = await fetch(`http://127.0.0.1:${port}/v1/models`);
  if (rejected.status !== 401) throw new Error("local proxy accepted an unauthenticated model request");
  const accepted = await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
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
  process.stdout.write(`cursor-codex-local\n\nCommands:\n  setup\n  models\n  key copy\n  mode local|builtins\n\nRun options:\n  --port <port>\n  --no-tunnel\n  --model <alias>\n  --effort <model-supported level>\n  --verbose\n`);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`cursor-codex-local: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
