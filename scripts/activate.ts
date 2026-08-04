import { chmod, cp, mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseBuildManifest, type BuildManifest } from "../src/build-id.ts";
import {
  APP_DIR,
  CURSOR_HELPER_EXTENSION_ID,
  HELPER_STATE_PATH,
  LAUNCH_AGENT_LABEL,
  LAUNCH_AGENT_PATH,
  LIFECYCLE_LOCK_PATH,
  RUNTIME_PATH,
} from "../src/constants.ts";
import { removeInstalledCliSymlink, runSetup, uninstallCursorHelper } from "../src/commands.ts";
import { ProviderConfigStore } from "../src/provider-config.ts";
import { acquireProcessLock } from "../src/process-lock.ts";
import { ProxyKeyStore } from "../src/security/keychain.ts";
import {
  commitInstallation,
  installLaunchAgent,
  persistentRunArguments,
  persistentRunArgumentsFromProgramArguments,
  rollbackInstallation,
  type LaunchAgentTransaction,
  verifyArtifactDigests,
  vsixBuildId,
} from "./activation.ts";
import { computeBuildId } from "./build-identity.ts";
import { buildArtifacts } from "./build.ts";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const binary = join(dist, "cursor-codex-local");
const vsix = join(dist, "cursor-codex-local-helper.vsix");
const appDir = APP_DIR;
const installDir = join(appDir, "current");
const runtimePath = RUNTIME_PATH;
const helperStatePath = HELPER_STATE_PATH;
const extensionsIndexPath = join(homedir(), ".cursor", "extensions", "extensions.json");
const launchAgentPath = LAUNCH_AGENT_PATH;
const launchLabel = LAUNCH_AGENT_LABEL;
const extensionId = CURSOR_HELPER_EXTENSION_ID;
const staleMs = 8_000;

export async function activate(args = process.argv.slice(2)): Promise<void> {
  if (process.platform !== "darwin") throw new Error("activation currently supports macOS only");
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("activation requires a per-user launchd domain");
  const release = await acquireProcessLock(LIFECYCLE_LOCK_PATH);
  try {
    await activateLocked(args, uid);
  } finally {
    await release();
  }
}

async function activateLocked(args: string[], uid: number): Promise<void> {
  const existingArgs = await existingPersistentRunArguments(launchAgentPath);
  const persistentArgs = args.length > 0
    ? persistentRunArguments(args)
    : existingArgs;
  await buildArtifacts(root, { lock: false });
  const parsedManifest = parseBuildManifest(await readJson(join(dist, "build.json")));
  if (!parsedManifest || parsedManifest.schemaVersion !== 2) throw new Error("build manifest is missing required integrity metadata");
  const manifest: BuildManifest = parsedManifest;
  if (manifest.target.platform !== process.platform || manifest.target.arch !== process.arch) {
    throw new Error(`build targets ${manifest.target.platform}/${manifest.target.arch}, not ${process.platform}/${process.arch}`);
  }
  await verifyArtifactDigests(manifest, dist);
  if (await vsixBuildId(vsix) !== manifest.buildId) throw new Error("helper VSIX build identity does not match build.json");
  if (await computeBuildId(root) !== manifest.buildId) throw new Error("source changed after build; rerun activation");

  const extensionBuildBefore = await installedExtensionBuildId();
  const helpersBeforeInstall = liveHelpers(await readJson(helperStatePath)).length;
  const stagedInstall = await stageInstallation(manifest);
  let previousInstall: string | null = null;
  let installationCommitted = false;
  let launchAgent: LaunchAgentTransaction | null = null;
  try {
    previousInstall = await commitInstallation(stagedInstall, installDir);
    installationCommitted = true;
    await runSetup({
      tunnel: !persistentArgs.includes("--no-tunnel"),
      vsixPath: join(installDir, "cursor-codex-local-helper.vsix"),
      cliPath: join(installDir, "cursor-codex-local"),
    });
    if (await installedExtensionBuildId() !== manifest.buildId) {
      throw new Error("Cursor installed a helper build that does not match the new proxy");
    }
    launchAgent = await installLaunchAgent(join(installDir, "cursor-codex-local"), persistentArgs, {
      appDir,
      launchAgentPath,
      launchLabel,
      uid,
      run: (command) => run(command),
      runResult,
    });
    const runtime = await waitForRuntime(manifest.buildId, 150_000);
    await verifyActivatedBoundary(runtime.port, manifest.buildId);

    await waitForLiveHelpers(manifest.buildId, 20_000, helpersBeforeInstall > 0);
    if (await computeBuildId(root) !== manifest.buildId) throw new Error("source changed during activation; rerun activation");
    await launchAgent.commit();
    if (previousInstall) await rm(previousInstall, { recursive: true, force: true }).catch(() => {});
    process.stdout.write(runtime.status === "ready"
      ? "Ready.\n"
      : "Installed. Add a provider in the opened app.\n");
  } catch (error) {
    const restore = async (): Promise<void> => {
      if (installationCommitted) await rollbackInstallation(previousInstall, installDir);
      else await rm(stagedInstall, { recursive: true, force: true });
      if (previousInstall) {
        await runSetup({
          tunnel: !existingArgs.includes("--no-tunnel"),
          vsixPath: join(installDir, "cursor-codex-local-helper.vsix"),
          cliPath: join(installDir, "cursor-codex-local"),
        });
      } else {
        if (extensionBuildBefore === null) await uninstallCursorHelper();
        await removeInstalledCliSymlink();
      }
    };
    try {
      if (launchAgent) await launchAgent.rollback(restore);
      else await restore();
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "activation and rollback both failed");
    }
    throw error;
  }
}

async function stageInstallation(manifest: BuildManifest): Promise<string> {
  await mkdir(appDir, { recursive: true, mode: 0o700 });
  await chmod(appDir, 0o700);
  const staged = join(appDir, `.next-${process.pid}-${crypto.randomUUID()}`);
  await mkdir(staged, { mode: 0o700 });
  try {
    await cp(binary, join(staged, "cursor-codex-local"));
    await chmod(join(staged, "cursor-codex-local"), 0o700);
    await cp(vsix, join(staged, "cursor-codex-local-helper.vsix"));
    await cp(join(dist, "build.json"), join(staged, "build.json"));
    await cp(join(dist, "LICENSE"), join(staged, "LICENSE"));
    await cp(join(dist, "THIRD_PARTY_NOTICES.md"), join(staged, "THIRD_PARTY_NOTICES.md"));
    const stagedManifest = parseBuildManifest(await readJson(join(staged, "build.json")));
    if (stagedManifest?.schemaVersion !== 2 || stagedManifest.buildId !== manifest.buildId) {
      throw new Error("staged installation identity mismatch");
    }
    await verifyArtifactDigests(stagedManifest, staged);
    return staged;
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    throw error;
  }
}

async function verifyActivatedBoundary(port: number, buildId: string): Promise<void> {
  const healthResponse = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5_000) });
  const health = await healthResponse.json().catch(() => null) as Record<string, unknown> | null;
  if (!healthResponse.ok || health?.status !== "ok" || health.build_id !== buildId) {
    throw new Error("the local health route does not match the activated build");
  }
  const key = await new ProxyKeyStore().get();
  if (!key) throw new Error("the current proxy key is missing from macOS Keychain");
  const modelsResponse = await fetch(`http://127.0.0.1:${port}/v1/models`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(5_000),
  });
  const body = await modelsResponse.json().catch(() => null) as { data?: unknown } | null;
  const config = await new ProviderConfigStore().read();
  const expected = new Set(config?.providers.flatMap((provider) => provider.models.map((model) => model.alias)) ?? []);
  const published = Array.isArray(body?.data) ? body.data.flatMap((model) => {
    const id = model && typeof model === "object" ? (model as { id?: unknown }).id : null;
    return typeof id === "string" ? [id] : [];
  }) : [];
  if (!modelsResponse.ok) throw new Error("authenticated /v1/models failed with the current Keychain key");
  if (expected.size === 0) {
    if (published.length > 0) throw new Error("authenticated /v1/models published an unconfigured model");
  } else if (!published.some((model) => expected.has(model))) {
    throw new Error("authenticated /v1/models did not publish a ready configured model");
  }
}

export async function waitForRuntime(
  buildId: string,
  timeoutMs: number,
  dependencies: {
    readRuntime?: () => Promise<unknown>;
    now?: () => number;
    processAlive?: (pid: number) => boolean;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<RuntimeRecord> {
  const now = dependencies.now ?? Date.now;
  const readRuntime = dependencies.readRuntime ?? (() => readJson(runtimePath));
  const isAlive = dependencies.processAlive ?? processAlive;
  const sleep = dependencies.sleep ?? Bun.sleep;
  const deadline = now() + timeoutMs;
  let last: RuntimeRecord | null = null;
  while (now() < deadline) {
    last = asRuntime(await readRuntime());
    const currentBuildIsLive = last !== null
      && last.buildId === buildId
      && now() - last.lastSeenAt >= -staleMs
      && now() - last.lastSeenAt <= staleMs
      && isAlive(last.pid);
    if (currentBuildIsLive) {
      if (last!.status === "ready") return last!;
      if (last!.status === "error" && Array.isArray(last!.providers) && last!.providers.length === 0) return last!;
      const noReadyReason = activationNoReadyReason(last);
      if (noReadyReason) throw new Error(`activated proxy has no ready providers: ${noReadyReason}`);
    }
    await sleep(250);
  }
  throw new Error(`activated proxy did not become ready${last?.buildId ? ` (last build ${last.buildId.slice(0, 12)})` : ""}`);
}

export function activationNoReadyReason(runtime: RuntimeRecord | null): string | null {
  if (!runtime || runtime.status !== "error" || !Array.isArray(runtime.providers)) return null;
  const providers: Array<{ name: string; ready: boolean; reason: string | null }> = [];
  for (const value of runtime.providers) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const provider = value as { name?: unknown; ready?: unknown; reason?: unknown };
    if (
      typeof provider.name !== "string"
      || typeof provider.ready !== "boolean"
      || (provider.reason !== null && typeof provider.reason !== "string")
    ) return null;
    providers.push({ name: provider.name, ready: provider.ready, reason: provider.reason });
  }
  if (providers.length === 0) return null;
  if (providers.some((provider) => provider.ready)) return null;
  const reasons = providers.map((provider) => `${provider.name}: ${provider.reason ?? "not ready"}`).join("; ");
  return safeRuntimeDiagnostic(reasons || runtime.lastError) ?? "no providers are configured";
}

async function waitForLiveHelpers(buildId: string, timeoutMs: number, required: boolean): Promise<number> {
  if (!required) return 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const live = liveHelpers(await readJson(helperStatePath));
    if (live.length > 0 && live.every((client) => client.buildId === buildId)) return live.length;
    await Bun.sleep(250);
  }
  const stale = liveHelpers(await readJson(helperStatePath)).map((client) => client.buildId ?? "unidentified");
  throw new Error(`active Cursor helper did not load build ${buildId.slice(0, 12)} (active: ${stale.join(", ") || "none"})`);
}

async function installedExtensionBuildId(): Promise<string | null> {
  const index = await readJson(extensionsIndexPath);
  if (!Array.isArray(index)) return null;
  const installed = [...index].reverse().find((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const identifier = (entry as { identifier?: { id?: unknown } }).identifier;
    return identifier?.id === extensionId;
  }) as { location?: { fsPath?: unknown } } | undefined;
  const extensionPath = installed?.location?.fsPath;
  if (typeof extensionPath !== "string") return null;
  const packageJson = await readJson(join(extensionPath, "package.json"));
  if (!packageJson || typeof packageJson !== "object" || Array.isArray(packageJson)) return null;
  const buildId = (packageJson as Record<string, unknown>).cursorCodexLocalBuildId;
  return typeof buildId === "string" ? buildId : null;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

async function run(command: string[], options: { cwd?: string } = {}): Promise<void> {
  const result = Bun.spawn(command, { ...options, stdout: "inherit", stderr: "inherit" });
  if (await result.exited !== 0) throw new Error(`command failed: ${command.join(" ")}`);
}

async function runResult(command: string[]): Promise<number> {
  const result = Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
  return result.exited;
}

async function existingPersistentRunArguments(path: string): Promise<string[]> {
  const child = Bun.spawn(
    ["/usr/bin/plutil", "-extract", "ProgramArguments", "json", "-o", "-", path],
    { stdout: "pipe", stderr: "ignore" },
  );
  const output = await new Response(child.stdout).text();
  if (await child.exited !== 0) return [];
  try {
    return persistentRunArgumentsFromProgramArguments(JSON.parse(output) as unknown);
  } catch (error) {
    throw new Error(`existing launch arguments are invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface RuntimeRecord {
  buildId: string;
  pid: number;
  port: number;
  lastSeenAt: number;
  status: string;
  tunnelUrl: string | null;
  lastError?: unknown;
  providers?: unknown;
}

function asRuntime(value: unknown): RuntimeRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const runtime = value as Partial<RuntimeRecord>;
  return typeof runtime.buildId === "string"
    && Number.isSafeInteger(runtime.pid)
    && runtime.pid! > 0
    && Number.isSafeInteger(runtime.port)
    && runtime.port! >= 0
    && runtime.port! <= 65535
    && Number.isFinite(runtime.lastSeenAt)
    && typeof runtime.status === "string"
    && (typeof runtime.tunnelUrl === "string" || runtime.tunnelUrl === null)
    ? runtime as RuntimeRecord
    : null;
}

function safeRuntimeDiagnostic(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const safe = value.replaceAll(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 500);
  return safe || null;
}

interface LiveHelper {
  lastSeenAt: number;
  buildId?: string;
}

function liveHelpers(value: unknown): LiveHelper[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const clients = (value as { clients?: unknown }).clients;
  if (!clients || typeof clients !== "object" || Array.isArray(clients)) return [];
  const now = Date.now();
  return Object.values(clients).filter((client): client is LiveHelper => {
    if (!client || typeof client !== "object") return false;
    const heartbeat = client as Partial<LiveHelper>;
    return Number.isFinite(heartbeat.lastSeenAt)
      && now - heartbeat.lastSeenAt! >= -staleMs
      && now - heartbeat.lastSeenAt! <= staleMs
      && (heartbeat.buildId === undefined || typeof heartbeat.buildId === "string");
  });
}

if (import.meta.main) await activate();
