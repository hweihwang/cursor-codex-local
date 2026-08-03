import { watch } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stopDirectProcess } from "../src/commands.ts";
import { browserLaunchCommand } from "../src/local-app.ts";
import { ProxyKeyStore } from "../src/security/keychain.ts";
import type { RuntimeState } from "../src/types.ts";
import { installLaunchAgent, vsixBuildId, type LaunchAgentTransaction } from "./activation.ts";

if (process.platform !== "darwin") throw new Error("test:macos-e2e requires macOS");
const uid = process.getuid?.();
if (uid === undefined) throw new Error("test:macos-e2e requires a per-user launchd domain");
const userId = uid;

const root = join(import.meta.dir, "..");
const temporary = await mkdtemp(join(tmpdir(), "ccl-macos-e2e-"));
try {
  await verifyCompiledArtifacts();
  await verifyDirectProcessEscalation();
  await verifyCompiledDaemonLaunchAgent();
  await verifyForcedLaunchAgent();
  process.stdout.write("Disposable macOS integration checks passed.\n");
} finally {
  await rm(temporary, { recursive: true, force: true });
}

async function verifyDirectProcessEscalation(): Promise<void> {
  const events = join(temporary, "direct-process.log");
  await writeFile(events, "", { mode: 0o600 });
  const child = Bun.spawn(["/bin/zsh", "-c", `
trap '' TERM
echo "ready $$" >> "$1"
while true; do /bin/sleep 0.1; done
`, "direct-process", events], { stdout: "ignore", stderr: "ignore" });
  try {
    await waitForEvent(events, (lines) => lines.includes(`ready ${child.pid}`), 5_000);
    await stopDirectProcess(child.pid, {
      timeoutMs: 150,
      verificationTimeoutMs: 2_000,
      pollIntervalMs: 10,
    });
    assert(await child.exited !== 0, "TERM-resistant direct process did not require force escalation");
    assert(!processAlive(child.pid), "direct process remained alive after SIGKILL verification");
  } finally {
    if (processAlive(child.pid)) process.kill(child.pid, "SIGKILL");
    await child.exited.catch(() => {});
  }
}

async function verifyCompiledArtifacts(): Promise<void> {
  const binary = join(root, "dist", "cursor-codex-local");
  const version = JSON.parse(await runOutput([binary, "version", "--json"])) as { version?: unknown };
  assert(version.version === "0.2.0", "compiled CLI version is not 0.2.0");

  const home = join(temporary, "home");
  const appDir = join(home, ".cursor-codex-local");
  const codexHome = join(home, ".codex");
  await mkdir(appDir, { recursive: true, mode: 0o700 });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await mkdir(join(home, "Library"), { recursive: true, mode: 0o700 });
  await symlink(join(homedir(), "Library", "Keychains"), join(home, "Library", "Keychains"));
  await chmod(appDir, 0o700);
  await writeFile(join(codexHome, "auth.json"), JSON.stringify({
    tokens: { access_token: "disposable-token", account_id: "disposable-account" },
  }), { mode: 0o600 });
  await writeFile(join(codexHome, "models_cache.json"), JSON.stringify({
    models: [{
      slug: "gpt-5.6-sol",
      display_name: "Disposable GPT",
      visibility: "list",
      default_reasoning_level: "max",
      supported_reasoning_levels: [{ effort: "max" }],
    }],
  }), { mode: 0o600 });
  const models = JSON.parse(await runOutput([binary, "models", "--json"], { ...process.env, HOME: home })) as { models?: unknown };
  assert(
    Array.isArray(models.models) && models.models.some((model) => (model as { alias?: unknown }).alias === "ccl-gpt-5.6-sol-max"),
    "compiled CLI migration did not publish the disposable Codex model",
  );
  const migrated = JSON.parse(await readFile(join(appDir, "config.json"), "utf8")) as {
    schemaVersion?: unknown;
    defaultModel?: unknown;
    providers?: Array<{ type?: unknown; codexHome?: unknown }>;
  };
  assert(
    migrated.schemaVersion === 1
      && migrated.defaultModel === "ccl-gpt-5.6-sol-max"
      && migrated.providers?.some((provider) => provider.type === "codex_subscription" && provider.codexHome === codexHome) === true,
    "compiled CLI did not persist the v1 legacy migration",
  );

  const vsix = join(root, "dist", "cursor-codex-local-helper.vsix");
  const manifest = JSON.parse(await readFile(join(root, "dist", "build.json"), "utf8")) as { buildId?: unknown };
  assert(await vsixBuildId(vsix) === manifest.buildId, "VSIX build identity does not match build.json");
  const packageJson = JSON.parse(await runOutput(["/usr/bin/unzip", "-p", vsix, "extension/package.json"])) as {
    version?: unknown;
    main?: unknown;
  };
  assert(packageJson.version === "0.2.0" && packageJson.main === "./extension.js", "VSIX package content is invalid");
  const listing = await runOutput(["/usr/bin/unzip", "-Z1", vsix]);
  for (const path of ["extension/extension.js", "extension/LICENSE", "extension/THIRD_PARTY_NOTICES.md"]) {
    assert(listing.split(/\r?\n/).includes(path), `VSIX is missing ${path}`);
  }

  const appUrl = "http://127.0.0.1:1234/";
  const launch = browserLaunchCommand(appUrl);
  assert(launch.stdin.includes(appUrl) && !launch.stdin.includes("#"), "browser launch must use the reloadable app URL");
}

async function verifyCompiledDaemonLaunchAgent(): Promise<void> {
  const suffix = crypto.randomUUID();
  const label = `local.cursor-codex-local.integration.compiled.${suffix}`;
  const directory = join(temporary, "compiled-daemon");
  const home = join(temporary, "home");
  const appDir = join(home, ".cursor-codex-local");
  const runtimePath = join(appDir, "runtime.json");
  const plist = join(directory, `${label}.plist`);
  const binary = join(root, "dist", "cursor-codex-local");
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const keyStore = new ProxyKeyStore();
  const keyBefore = await keyStore.get();
  let transaction: LaunchAgentTransaction | null = null;
  let finishUpload: (() => void) | undefined;
  let pendingRequest: Promise<Response> | null = null;
  let pendingKickstart: Promise<void> | null = null;
  try {
    transaction = await installLaunchAgent("/usr/bin/env", [`HOME=${home}`, binary, "--no-tunnel"], {
      appDir: directory,
      launchAgentPath: plist,
      launchLabel: label,
      uid: userId,
      run,
      runResult,
    });
    const first = await waitForRuntime(runtimePath, (runtime) => runtime.status === "ready", 20_000);
    const key = await keyStore.get();
    assert(key !== null, "compiled daemon did not create or load its proxy key");
    const plistText = await readFile(plist, "utf8");
    assert(plistText.includes("<key>ExitTimeOut</key>\n  <integer>15</integer>"), "compiled daemon LaunchAgent ExitTimeOut is not 15 seconds");

    const uploadReleased = new Promise<void>((resolve) => { finishUpload = resolve; });
    pendingRequest = fetch(`http://127.0.0.1:${first.port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          await uploadReleased;
          controller.enqueue(new TextEncoder().encode("}"));
          controller.close();
        },
      }),
    });
    await waitForRuntime(runtimePath, (runtime) => runtime.pid === first.pid && runtime.inFlightRequests === 1, 5_000);

    pendingKickstart = run(["/bin/launchctl", "kickstart", "-k", `gui/${userId}/${label}`]);
    const draining = await waitForRuntime(runtimePath, (runtime) => runtime.pid === first.pid && runtime.status === "draining", 5_000);
    assert(draining.inFlightRequests === 1, "compiled daemon lost the active request before its drain window");
    assert(processAlive(first.pid), "compiled daemon exited before its active request drained");

    finishUpload!();
    const response = await pendingRequest;
    assert(response.status === 400, "compiled daemon did not finish the active request during drain");
    await response.arrayBuffer();
    await pendingKickstart;
    const restarted = await waitForRuntime(runtimePath, (runtime) => runtime.status === "ready" && runtime.pid !== first.pid, 20_000);
    assert(!processAlive(first.pid), "replaced compiled daemon remained alive after graceful drain");
    assert(processAlive(restarted.pid), "replacement compiled daemon was not running");

    await transaction.rollback();
    transaction = null;
    assert(await runResult(["/bin/launchctl", "print", `gui/${userId}/${label}`]) !== 0, "compiled daemon LaunchAgent remained loaded");
    assert(!processAlive(restarted.pid), "replacement compiled daemon remained alive after rollback");
  } finally {
    finishPendingUpload();
    const pending: Promise<unknown>[] = [];
    if (pendingRequest) pending.push(pendingRequest);
    if (pendingKickstart) pending.push(pendingKickstart);
    await Promise.allSettled(pending);
    await transaction?.rollback().catch(() => {});
    await runResult(["/bin/launchctl", "bootout", `gui/${userId}/${label}`]).catch(() => 0);
    if (keyBefore === null) await keyStore.delete().catch(() => {});
  }

  function finishPendingUpload(): void {
    try {
      finishUpload?.();
    } catch {
      // The request may already have completed.
    }
  }
}

async function verifyForcedLaunchAgent(): Promise<void> {
  const suffix = crypto.randomUUID();
  const label = `local.cursor-codex-local.integration.${suffix}`;
  const directory = join(temporary, "force");
  const appDir = join(directory, "app");
  const plist = join(directory, `${label}.plist`);
  const events = join(directory, "events.log");
  const executable = join(directory, "agent.zsh");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(events, "", { mode: 0o600 });
  await writeFile(executable, `#!/bin/zsh
events="$1"
echo "start $$" >> "$events"
trap '' TERM
while true; do /bin/sleep 0.1; done
`, { mode: 0o700 });
  let transaction: LaunchAgentTransaction | null = null;
  try {
    transaction = await installLaunchAgent(executable, [events], {
      appDir,
      launchAgentPath: plist,
      launchLabel: label,
      uid: userId,
      run,
      runResult,
    });
    await waitForEvent(events, (lines) => lines.some((line) => line.startsWith("start ")), 5_000);
    const plistText = await readFile(plist, "utf8");
    assert(plistText.includes("<key>ExitTimeOut</key>\n  <integer>15</integer>"), "LaunchAgent ExitTimeOut is not 15 seconds");
    const firstPid = Number((await eventLines(events)).find((line) => line.startsWith("start "))!.slice(6));
    await transaction.rollback();
    transaction = null;
    assert(await runResult(["/bin/launchctl", "print", `gui/${userId}/${label}`]) !== 0, "disposable LaunchAgent remained loaded");
    assert(!processAlive(firstPid), "launchd did not force-stop the TERM-resistant disposable process");
  } finally {
    await transaction?.rollback().catch(() => {});
    await runResult(["/bin/launchctl", "bootout", `gui/${userId}/${label}`]).catch(() => 0);
  }
}

async function waitForEvent(path: string, condition: (lines: string[]) => boolean, timeoutMs: number): Promise<void> {
  if (condition(await eventLines(path))) return;
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      watcher.close();
      if (error) reject(error);
      else resolve();
    };
    const check = async () => {
      try {
        if (!condition(await eventLines(path))) return;
        finish();
      } catch (error) {
        finish(error);
      }
    };
    const watcher = watch(path, () => { void check(); });
    timer = setTimeout(() => finish(new Error(`timed out waiting for disposable LaunchAgent event in ${path}`)), timeoutMs);
    void check();
  });
}

async function waitForRuntime(
  path: string,
  condition: (runtime: RuntimeState) => boolean,
  timeoutMs: number,
): Promise<RuntimeState> {
  const read = async (): Promise<RuntimeState | null> => {
    try {
      const runtime = JSON.parse(await readFile(path, "utf8")) as RuntimeState;
      return condition(runtime) ? runtime : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
  };
  const existing = await read();
  if (existing) return existing;
  return new Promise<RuntimeState>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (runtime?: RuntimeState, error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      watcher.close();
      if (error) reject(error);
      else resolve(runtime!);
    };
    const check = async () => {
      try {
        const runtime = await read();
        if (runtime) finish(runtime);
      } catch (error) {
        finish(undefined, error);
      }
    };
    const watcher = watch(dirname(path), () => { void check(); });
    timer = setTimeout(() => finish(undefined, new Error(`timed out waiting for compiled daemon runtime at ${path}`)), timeoutMs);
    void check();
  });
}

async function eventLines(path: string): Promise<string[]> {
  return (await readFile(path, "utf8")).trim().split(/\r?\n/).filter(Boolean);
}

async function run(command: string[]): Promise<void> {
  const result = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([result.exited, new Response(result.stderr).text()]);
  if (exitCode !== 0) throw new Error(`${command[0]} failed: ${stderr.trim() || `exit ${exitCode}`}`);
}

async function runResult(command: string[]): Promise<number> {
  return Bun.spawn(command, { stdout: "ignore", stderr: "ignore" }).exited;
}

async function runOutput(command: string[], env?: Record<string, string | undefined>): Promise<string> {
  const result = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
  const [exitCode, stdout, stderr] = await Promise.all([
    result.exited,
    new Response(result.stdout).text(),
    new Response(result.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`${command[0]} failed: ${stderr.trim() || `exit ${exitCode}`}`);
  return stdout;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
