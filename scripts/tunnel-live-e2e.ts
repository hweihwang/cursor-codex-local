import { BUILD_ID } from "../src/build-id.ts";
import { findCloudflared } from "../src/commands.ts";
import { Logger } from "../src/log.ts";
import { parseProvidersConfig } from "../src/provider-config.ts";
import { ProviderRegistry } from "../src/provider-registry.ts";
import { startServer } from "../src/server.ts";
import { QuickTunnel, waitForQuickTunnelBoundary } from "../src/tunnel.ts";

const cloudflared = await findCloudflared();
if (!cloudflared) throw new Error("tunnel live E2E requires cloudflared");

const registry = await ProviderRegistry.create(parseProvidersConfig({ schemaVersion: 1, defaultModel: null, providers: [] }));
const proxyKey = `tunnel-${crypto.randomUUID()}`;
const instanceNonce = crypto.randomUUID();
const server = startServer({
  config: {
    host: "127.0.0.1",
    port: 0,
    tunnel: false,
    defaultModel: "",
    defaultReasoningEffort: null,
    nativeWebSearch: false,
    verbose: false,
  },
  buildId: BUILD_ID,
  proxyKey,
  installationId: crypto.randomUUID(),
  instanceNonce,
  registry,
  logger: new Logger(false),
});

let started: Awaited<ReturnType<typeof QuickTunnel.startWithUrl>> | null = null;
try {
  const port = server.port;
  if (typeof port !== "number") throw new Error("tunnel live E2E server did not bind a TCP port");
  started = await QuickTunnel.startWithUrl(port, new Logger(false), cloudflared);
  await waitForQuickTunnelBoundary(started.url, {
    expectedInstanceNonce: instanceNonce,
    timeoutMs: 90_000,
    initialDelayMs: 5_000,
  });
  const health = await fetch(`${started.url}/health`);
  const healthBody = await health.json() as { build_id?: unknown; instance_nonce?: unknown };
  assert(health.status === 200 && healthBody.build_id === BUILD_ID && healthBody.instance_nonce === instanceNonce, "tunnel health reached the wrong build or instance");
  assert(health.headers.get("cache-control") === "no-store", "tunnel health response was cacheable");
  assert(health.headers.get("access-control-allow-origin") === null, "tunnel health exposed CORS");

  const unauthorized = await fetch(`${started.url}/v1/models`);
  await unauthorized.body?.cancel();
  assert(unauthorized.status === 401, "tunnel accepted unauthenticated models access");
  const authorized = await fetch(`${started.url}/v1/models`, { headers: { authorization: `Bearer ${proxyKey}` } });
  const models = await authorized.json() as { data?: unknown };
  assert(authorized.status === 200 && Array.isArray(models.data), "tunnel rejected authenticated models access");
  assert(authorized.headers.get("access-control-allow-origin") === null, "tunnel models endpoint exposed CORS");

  process.stdout.write(`${JSON.stringify({ status: "passed", buildId: BUILD_ID, health: 200, unauthorizedModels: 401, authorizedModels: 200, cors: false })}\n`);
} finally {
  await started?.tunnel.stop().catch(() => {});
  await server.stop(true);
  registry.close();
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
