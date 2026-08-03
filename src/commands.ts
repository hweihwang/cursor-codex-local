import { access, lstat, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  APP_DIR,
  APP_NAME,
  CLI_SYMLINK_PATH,
  CONFIG_PATH,
  CURSOR_HELPER_EXTENSION_ID,
  HELPER_STATE_PATH,
  LAUNCH_AGENT_LABEL,
  LAUNCH_AGENT_PATH,
  DIRECT_PROCESS_STOP_TIMEOUT_MS,
  LAUNCHD_REMOVAL_TIMEOUT_MS,
  INSTALLATION_ID_PATH,
  LIFECYCLE_LOCK_PATH,
} from "./constants.ts";
import { clinePassKeychainServices } from "./clinepass.ts";
import { reconcileCursorApiMode } from "./cursor-api-mode.ts";
import { ensurePrivateDir, removeIfExists } from "./fs.ts";
import { installationId } from "./installation.ts";
import { acquireProcessLock } from "./process-lock.ts";
import { ProviderConfigStore, type ProvidersConfig } from "./provider-config.ts";
import { ProviderRegistry } from "./provider-registry.ts";
import { readRuntimeState, runtimeIsFreshState, runtimeProviderSummaries, writeCustomApiMode } from "./runtime.ts";
import { ProviderCredentialStore, ProxyKeyStore } from "./security/keychain.ts";

export interface SetupOptions {
  tunnel?: boolean;
  vsixPath?: string;
  cliPath?: string;
}

export interface SetupResult {
  key: string;
  installationId: string;
}

export interface DirectProcessStopOptions {
  timeoutMs?: number;
  verificationTimeoutMs?: number;
  pollIntervalMs?: number;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  isAlive?: (pid: number) => boolean;
  sleep?: (milliseconds: number) => Promise<void>;
}

async function executable(path: string): Promise<boolean> {
  try { await access(path, fsConstants.X_OK); return true; } catch { return false; }
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

export async function findCursorCli(): Promise<string | null> {
  const candidates = [
    process.env.CURSOR_CLI,
    "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
    join(homedir(), "Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
  ].filter((value): value is string => !!value);
  for (const candidate of candidates) if (await executable(candidate)) return candidate;
  return null;
}

export async function findCloudflared(): Promise<string | null> {
  const candidates = [process.env.CLOUDFLARED, "/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"]
    .filter((value): value is string => !!value);
  for (const candidate of candidates) if (await executable(candidate)) return candidate;
  return null;
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  if (process.platform !== "darwin") throw new Error("cursor-codex-local currently supports macOS only");
  await ensurePrivateDir(APP_DIR);
  const providerConfig = await new ProviderConfigStore().readOrMigrate({
    readLegacyClinePassCredential: async (slot) => {
      const service = clinePassKeychainServices()[slot - 1];
      return service ? new ProxyKeyStore({ service }).get() : null;
    },
  });
  const tunnel = options.tunnel !== false;
  const cloudflared = tunnel ? await findCloudflared() : null;
  if (tunnel && !cloudflared) throw new Error("cloudflared was not found; install it with `brew install cloudflared`, or run setup with `--no-tunnel`");
  const cursor = await findCursorCli();
  if (!cursor) throw new Error("Cursor CLI was not found; install Cursor in /Applications");
  const vsixCandidates = options.vsixPath ? [options.vsixPath] : [
    join(dirname(process.execPath), "cursor-codex-local-helper.vsix"),
    join(import.meta.dir, "..", "dist", "cursor-codex-local-helper.vsix"),
  ];
  const vsix = (await Promise.all(vsixCandidates.map(async (path) => await exists(path) ? path : null))).find(Boolean);
  if (!vsix) throw new Error("Cursor helper VSIX was not found; run `bun run build` first");
  const [key, id] = await Promise.all([new ProxyKeyStore().getOrCreate(), installationId()]);
  const install = Bun.spawn([cursor, "--install-extension", vsix, "--force"], { stdout: "inherit", stderr: "inherit" });
  if (await install.exited !== 0) throw new Error("Cursor helper installation failed");
  const cliPath = options.cliPath ?? (basename(process.execPath) === APP_NAME ? process.execPath : null);
  const link = cliPath ? await installCliSymlink(cliPath) : { status: "skipped" as const };
  const command = link.status === "installed" || link.status === "existing" ? APP_NAME : cliPath;
  process.stdout.write(
    `Setup complete.\n` +
    `Providers configured: ${providerConfig.providers.length}\n` +
    `Proxy key: ${key.created ? "created" : "already present"} in macOS Keychain\n` +
    `cloudflared: ${tunnel ? cloudflared : "not required (--no-tunnel)"}\n` +
    (link.status === "collision" ? `CLI link: ${CLI_SYMLINK_PATH} already belongs to another program\n` : "") +
    (command ? `Run: ${command}\n` : ""),
  );
  return { key: key.key, installationId: id };
}

export async function copyProxyKey(): Promise<void> {
  const key = await new ProxyKeyStore().get();
  if (!key) throw new Error(`proxy key does not exist; run \`${cliInvocation()} setup\``);
  const clipboard = Bun.spawn(["/usr/bin/pbcopy"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  clipboard.stdin.write(key);
  clipboard.stdin.end();
  if (await clipboard.exited !== 0) throw new Error("could not copy the proxy key");
  expireClipboard(key);
  process.stdout.write("Proxy key copied to the clipboard; it will be cleared in 30 seconds if unchanged.\n");
}

export async function rotateProxyKey(): Promise<"restarted" | "stopped" | "not-running"> {
  return withLifecycleLock(async () => {
    await new ProxyKeyStore().rotate();
    const restarted = await restartProxy();
    const status = restarted === "restarted" ? " The managed proxy was restarted."
      : restarted === "stopped" ? " A manually started proxy was stopped; start it again to use the new key."
      : "";
    process.stdout.write(`Proxy key rotated in macOS Keychain.${status} Copy it with \`${cliInvocation()} key copy\`.\n`);
    return restarted;
  });
}

export async function revokeProxyKey(): Promise<boolean> {
  return withLifecycleLock(async () => {
    await stopManagedProxy(true);
    const deleted = await new ProxyKeyStore().delete();
    await writeCustomApiMode(false);
    await removeIfExists(HELPER_STATE_PATH);
    await reconcileCursorApiMode(null).catch(() => {});
    process.stdout.write(deleted ? "Proxy key revoked and the managed proxy stopped.\n" : "Proxy key was already absent; the managed proxy is stopped.\n");
    return deleted;
  });
}

export async function printModels(json = false): Promise<void> {
  const config = await withLifecycleLock(() => new ProviderConfigStore().readOrMigrate({
    readLegacyClinePassCredential: async (slot) => {
      const service = clinePassKeychainServices()[slot - 1];
      return service ? new ProxyKeyStore({ service }).get() : null;
    },
  }));
  const runtime = await readRuntimeState().catch(() => null);
  const liveSummaries = runtimeProviderSummaries(config, runtime);
  const registry = liveSummaries ? null : await ProviderRegistry.create(config);
  try {
    const readiness = new Map((liveSummaries ?? registry!.summaries()).map((provider) => [provider.id, provider.ready]));
    const models = config.providers.flatMap((provider) => provider.models.map((model) => ({
      alias: model.alias,
      providerId: provider.id,
      providerName: provider.name,
      providerType: provider.type,
      upstreamModel: model.upstreamModel,
      ready: readiness.get(provider.id) === true,
      default: config.defaultModel === model.alias,
    })));
    if (json) process.stdout.write(`${JSON.stringify({ models })}\n`);
    else for (const model of models) {
      process.stdout.write(`${model.alias}\t${model.providerName}\t${model.providerType}\t${model.upstreamModel}\t${model.ready ? "ready" : "unready"}${model.default ? "\tdefault" : ""}\n`);
    }
  } finally {
    registry?.close();
  }
}

export async function setMode(mode: "local" | "builtins"): Promise<void> {
  await withLifecycleLock(async () => {
    await writeCustomApiMode(mode === "local");
    process.stdout.write(mode === "local" ? "Cursor custom API mode enabled.\n" : "Cursor built-in model mode enabled.\n");
  });
}

export async function runUninstall(keepConfig = false): Promise<void> {
  if (process.platform !== "darwin") throw new Error("cursor-codex-local currently supports macOS only");
  const errors: string[] = [];
  let preserveConfigForCredentialCleanup = keepConfig;
  await writeCustomApiMode(false).catch((error) => errors.push(errorMessage(error)));
  await stopManagedProxy(true);
  await removeIfExists(HELPER_STATE_PATH).catch((error) => errors.push(errorMessage(error)));
  await reconcileCursorApiMode(null).catch((error) => errors.push(`could not restore Cursor built-in mode: ${errorMessage(error)}`));
  await uninstallCursorHelper().catch((error) => errors.push(errorMessage(error)));
  await removeIfExists(HELPER_STATE_PATH).catch((error) => errors.push(errorMessage(error)));
  await reconcileCursorApiMode(null).catch((error) => errors.push(`could not confirm Cursor built-in mode: ${errorMessage(error)}`));
  if (!keepConfig) {
    const providerConfig = await new ProviderConfigStore().read().catch((error) => {
      errors.push(`could not read provider config for credential cleanup: ${errorMessage(error)}`);
      preserveConfigForCredentialCleanup = true;
      return null;
    });
    if (providerConfig) {
      const credentialStore = new ProviderCredentialStore();
      await deleteProjectCredentialsTransactionally(
        providerConfig,
        credentialStore,
        () => removeIfExists(CONFIG_PATH),
      ).catch((error) => {
        preserveConfigForCredentialCleanup = true;
        errors.push(errorMessage(error));
      });
    }
  }
  await new ProxyKeyStore().delete().catch((error) => errors.push(errorMessage(error)));
  await removeInstalledCliSymlink().catch((error) => errors.push(errorMessage(error)));
  if (preserveConfigForCredentialCleanup) await removeAppContentsExcept([CONFIG_PATH, INSTALLATION_ID_PATH]).catch((error) => errors.push(errorMessage(error)));
  else await rm(APP_DIR, { recursive: true, force: true }).catch((error) => errors.push(errorMessage(error)));
  if (errors.length > 0) throw new Error(`uninstall completed with errors: ${errors.join("; ")}`);
  process.stdout.write(keepConfig
    ? "Uninstalled cursor-codex-local while preserving provider config, installation identity, and project provider credentials.\n"
    : "Uninstalled cursor-codex-local, restored Cursor built-in mode, and removed project-owned credentials.\n");
}

export function projectCredentialReferences(config: ProvidersConfig): Array<{ providerId: string; credentialId: string }> {
  return config.providers.flatMap((provider) => provider.type === "codex_subscription"
    ? []
    : provider.credentials.flatMap((credential) => credential.source === "project_keychain"
      ? [{ providerId: provider.id, credentialId: credential.id }]
      : []));
}

export async function deleteProjectCredentialsTransactionally(
  config: ProvidersConfig,
  credentialStore: Pick<ProviderCredentialStore, "get" | "set" | "delete">,
  commit: () => Promise<void> = async () => {},
): Promise<void> {
  const credentials: Array<{ providerId: string; credentialId: string; secret: string | null }> = [];
  for (const reference of projectCredentialReferences(config)) {
    credentials.push({
      ...reference,
      secret: await credentialStore.get(reference.providerId, reference.credentialId),
    });
  }
  try {
    for (const credential of credentials) {
      if (credential.secret === null) continue;
      const removed = await credentialStore.delete(credential.providerId, credential.credentialId);
      if (!removed) throw new Error(`credential ${credential.credentialId} could not be deleted`);
    }
    await commit();
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const credential of credentials) {
      if (credential.secret === null) continue;
      await credentialStore.set(credential.providerId, credential.credentialId, credential.secret)
        .catch((rollbackError) => rollbackErrors.push(errorMessage(rollbackError)));
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`${errorMessage(error)}; Keychain rollback failed: ${rollbackErrors.join("; ")}`, { cause: error });
    }
    throw error;
  }
}

export async function installCliSymlink(
  executablePath: string,
  linkPath = CLI_SYMLINK_PATH,
): Promise<{ status: "installed" | "existing" | "collision" }> {
  await mkdir(dirname(linkPath), { recursive: true, mode: 0o755 });
  try {
    await symlink(executablePath, linkPath);
    return { status: "installed" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  try {
    const info = await lstat(linkPath);
    if (!info.isSymbolicLink()) return { status: "collision" };
    const target = await readlink(linkPath);
    return resolve(dirname(linkPath), target) === resolve(executablePath)
      ? { status: "existing" }
      : { status: "collision" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return installCliSymlink(executablePath, linkPath);
    throw error;
  }
}

export async function uninstallCursorHelper(): Promise<boolean> {
  const cursor = await findCursorCli();
  if (!cursor) throw new Error("Cursor CLI was not found; the helper extension could not be uninstalled");
  const listed = Bun.spawn([cursor, "--list-extensions"], { stdout: "pipe", stderr: "pipe" });
  const [listExit, stdout] = await Promise.all([
    listed.exited,
    new Response(listed.stdout).text(),
    new Response(listed.stderr).text(),
  ]);
  if (listExit === 0 && !stdout.split(/\r?\n/).some((line) => line.trim().toLowerCase() === CURSOR_HELPER_EXTENSION_ID)) return false;
  const uninstall = Bun.spawn([cursor, "--uninstall-extension", CURSOR_HELPER_EXTENSION_ID], { stdout: "inherit", stderr: "inherit" });
  if (await uninstall.exited !== 0) throw new Error("Cursor helper uninstallation failed");
  return true;
}

export async function removeInstalledCliSymlink(): Promise<void> {
  try {
    const info = await lstat(CLI_SYMLINK_PATH);
    if (!info.isSymbolicLink()) return;
    const target = resolve(dirname(CLI_SYMLINK_PATH), await readlink(CLI_SYMLINK_PATH));
    const appRoot = `${resolve(APP_DIR)}/`;
    if (target.startsWith(appRoot)) await rm(CLI_SYMLINK_PATH, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function stopManagedProxy(removePlist: boolean): Promise<void> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("a per-user launchd domain is required");
  const service = `gui/${uid}/${LAUNCH_AGENT_LABEL}`;
  const bootout = Bun.spawn(["/bin/launchctl", "bootout", service], { stdout: "ignore", stderr: "ignore" });
  await bootout.exited;
  const deadline = Date.now() + LAUNCHD_REMOVAL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const print = Bun.spawn(["/bin/launchctl", "print", service], { stdout: "ignore", stderr: "ignore" });
    if (await print.exited !== 0) break;
    await Bun.sleep(100);
  }
  const stillLoaded = Bun.spawn(["/bin/launchctl", "print", service], { stdout: "ignore", stderr: "ignore" });
  if (await stillLoaded.exited === 0) throw new Error(`timed out removing launchd service ${service}`);
  const runtime = await readRuntimeState();
  if (runtimeIsFreshState(runtime)) {
    await stopDirectProcess(runtime.pid);
  }
  if (removePlist) await rm(LAUNCH_AGENT_PATH, { force: true });
}

export async function restartProxy(): Promise<"restarted" | "stopped" | "not-running"> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("a per-user launchd domain is required");
  const child = Bun.spawn(
    ["/bin/launchctl", "kickstart", "-k", `gui/${uid}/${LAUNCH_AGENT_LABEL}`],
    { stdout: "ignore", stderr: "ignore" },
  );
  if (await child.exited === 0) return "restarted";
  const runtime = await readRuntimeState();
  if (!runtimeIsFreshState(runtime)) return "not-running";
  await stopDirectProcess(runtime.pid);
  return "stopped";
}

export async function stopDirectProcess(pid: number, options: DirectProcessStopOptions = {}): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`invalid proxy process id: ${pid}`);
  if (pid === process.pid && options.kill === undefined) throw new Error("refusing to stop the current control process");
  const kill = options.kill ?? ((target: number, signal: NodeJS.Signals | 0) => process.kill(target, signal));
  const isAlive = options.isAlive ?? processAlive;
  const sleep = options.sleep ?? Bun.sleep;
  if (!isAlive(pid)) return;
  try {
    kill(pid, "SIGTERM");
  } catch (error) {
    if (isAlive(pid)) throw new Error(`could not send SIGTERM to proxy process ${pid}: ${errorMessage(error)}`, { cause: error });
    return;
  }
  const timeoutMs = Math.max(0, options.timeoutMs ?? DIRECT_PROCESS_STOP_TIMEOUT_MS);
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 50);
  const stopDeadline = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < stopDeadline) await sleep(Math.min(pollIntervalMs, Math.max(1, stopDeadline - Date.now())));
  if (!isAlive(pid)) return;
  try {
    kill(pid, "SIGKILL");
  } catch (error) {
    if (isAlive(pid)) throw new Error(`could not send SIGKILL to proxy process ${pid}: ${errorMessage(error)}`, { cause: error });
    return;
  }
  const verificationDeadline = Date.now() + Math.max(0, options.verificationTimeoutMs ?? 2_000);
  while (isAlive(pid) && Date.now() < verificationDeadline) {
    await sleep(Math.min(25, Math.max(1, verificationDeadline - Date.now())));
  }
  if (isAlive(pid)) throw new Error(`proxy process ${pid} did not stop after SIGKILL`);
}

function expireClipboard(secret: string): void {
  const child = Bun.spawn([
    "/bin/sh",
    "-c",
    'IFS= read -r secret || exit 0; /bin/sleep 30; [ "$(/usr/bin/pbpaste)" = "$secret" ] || exit 0; /usr/bin/pbcopy </dev/null',
  ], { stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true });
  child.stdin.write(`${secret}\n`);
  child.stdin.end();
  child.unref();
}

function mask(value: string): string {
  return value.length <= 8 ? "********" : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withLifecycleLock<T>(action: () => Promise<T>): Promise<T> {
  const release = await acquireProcessLock(LIFECYCLE_LOCK_PATH);
  try {
    return await action();
  } finally {
    await release();
  }
}

function cliInvocation(): string {
  return basename(process.execPath) === APP_NAME ? process.execPath : "bun run src/main.ts";
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function removeAppContentsExcept(paths: readonly string[]): Promise<void> {
  const keep = new Set(paths.map((path) => resolve(path)));
  let entries: string[];
  try {
    entries = await readdir(APP_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(APP_DIR, entry);
    if (!keep.has(resolve(path))) await rm(path, { recursive: true, force: true });
  }
}
