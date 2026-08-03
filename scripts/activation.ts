import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BuildManifest } from "../src/build-id.ts";
import { LAUNCHD_EXIT_TIMEOUT_SECONDS, LAUNCHD_REMOVAL_TIMEOUT_MS } from "../src/constants.ts";

export type RunCommand = (command: string[]) => Promise<void>;
export type RunResult = (command: string[]) => Promise<number>;

export interface LaunchAgentTransaction {
  commit(): Promise<void>;
  rollback(beforeBootstrap?: () => Promise<void>): Promise<void>;
}

export interface InstallLaunchAgentOptions {
  appDir: string;
  launchAgentPath: string;
  launchLabel: string;
  uid: number;
  run: RunCommand;
  runResult: RunResult;
  sleep?: (milliseconds: number) => Promise<void>;
  removalTimeoutMs?: number;
}

export function persistentRunArguments(args: string[]): string[] {
  const flags = new Set(["--no-tunnel", "--verbose"]);
  const valued = new Set(["--port", "--tunnel-id", "--tunnel-url"]);
  const removedFlags = new Set(["--no-web-search"]);
  const removedValued = new Set(["--model", "--effort"]);
  const output: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (seen.has(argument)) throw new Error(`duplicate activation option: ${argument}`);
    seen.add(argument);
    if (flags.has(argument)) {
      output.push(argument);
      continue;
    }
    if (removedFlags.has(argument)) continue;
    if (valued.has(argument) || removedValued.has(argument)) {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value`);
      if (argument === "--port" && (!/^\d+$/.test(value) || Number(value) > 65535)) {
        throw new Error("--port must use integer syntax between 0 and 65535");
      }
      if (valued.has(argument)) output.push(argument, value);
      index += 1;
      continue;
    }
    throw new Error(`unsupported activation option: ${argument}`);
  }
  return output;
}

export async function verifyArtifactDigests(manifest: BuildManifest, directory: string): Promise<void> {
  const expected = [
    ["cursor-codex-local", manifest.artifacts.cli],
    ["cursor-codex-local-helper.vsix", manifest.artifacts.vsix],
  ] as const;
  for (const [file, artifact] of expected) {
    if (artifact.file !== file) throw new Error(`build manifest names an unexpected ${file} artifact`);
    let digest: string;
    try {
      digest = createHash("sha256").update(await readFile(join(directory, file))).digest("hex");
    } catch (error) {
      throw new Error(`could not read ${file} for digest verification: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (digest !== artifact.sha256) throw new Error(`${file} SHA-256 does not match build.json`);
  }
}

export async function vsixBuildId(path: string): Promise<string> {
  const child = Bun.spawn(["/usr/bin/unzip", "-p", path, "extension/package.json"], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`could not inspect helper VSIX: ${stderr.trim() || `unzip exited ${exitCode}`}`);
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch (error) {
    throw new Error(`helper VSIX package.json is invalid: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("helper VSIX package.json is invalid");
  const buildId = (value as Record<string, unknown>).cursorCodexLocalBuildId;
  if (typeof buildId !== "string" || !/^[0-9a-f]{64}$/.test(buildId)) throw new Error("helper VSIX does not contain a valid build identity");
  return buildId;
}

export function persistentRunArgumentsFromProgramArguments(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((argument) => typeof argument !== "string")) return [];
  return persistentRunArguments((value as string[]).slice(1));
}

export async function commitInstallation(staged: string, installDir: string): Promise<string | null> {
  const previous = join(dirname(installDir), `.previous-${uniqueSuffix()}`);
  let hadPrevious = false;
  try {
    await rename(installDir, previous);
    hadPrevious = true;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  try {
    await rename(staged, installDir);
  } catch (error) {
    if (hadPrevious) {
      try {
        await rename(previous, installDir);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], "installation commit and restore both failed");
      }
    }
    throw error;
  }
  return hadPrevious ? previous : null;
}

export async function rollbackInstallation(previous: string | null, installDir: string): Promise<void> {
  const failed = join(dirname(installDir), `.failed-${uniqueSuffix()}`);
  let movedFailed = false;
  try {
    await rename(installDir, failed);
    movedFailed = true;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (previous) {
    try {
      await rename(previous, installDir);
    } catch (error) {
      if (movedFailed) await rename(failed, installDir).catch(() => {});
      throw error;
    }
  }
  if (movedFailed) await rm(failed, { recursive: true, force: true });
}

export async function installLaunchAgent(
  executable: string,
  args: string[],
  options: InstallLaunchAgentOptions,
): Promise<LaunchAgentTransaction> {
  await mkdir(options.appDir, { recursive: true, mode: 0o700 });
  await chmod(options.appDir, 0o700);
  await mkdir(dirname(options.launchAgentPath), { recursive: true });
  const plist = launchAgentPlist(executable, args, options.appDir, options.launchLabel);
  const temporary = `${options.launchAgentPath}.${uniqueSuffix()}.tmp`;
  const previousPlist = `${options.launchAgentPath}.previous-${uniqueSuffix()}`;
  let temporaryExists = false;
  let hadPrevious = false;
  let installed = false;
  try {
    await writeFile(temporary, plist, { mode: 0o600, flag: "wx" });
    temporaryExists = true;
    await options.run(["/usr/bin/plutil", "-lint", temporary]);
    try {
      await rename(options.launchAgentPath, previousPlist);
      hadPrevious = true;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    await rename(temporary, options.launchAgentPath);
    temporaryExists = false;
    installed = true;
    await chmod(options.launchAgentPath, 0o600);
  } catch (error) {
    if (temporaryExists) await rm(temporary, { force: true }).catch(() => {});
    if (hadPrevious && !installed) await rename(previousPlist, options.launchAgentPath).catch(() => {});
    throw error;
  }

  const domain = `gui/${options.uid}`;
  const service = `${domain}/${options.launchLabel}`;
  const sleep = options.sleep ?? ((milliseconds) => Bun.sleep(milliseconds));
  let settled = false;
  const restore = async (beforeBootstrap?: () => Promise<void>): Promise<void> => {
    if (settled) return;
    settled = true;
    const errors: unknown[] = [];
    await options.runResult(["/bin/launchctl", "bootout", service]).catch((error) => errors.push(error));
    await waitForLaunchServiceRemoval(
      service,
      options.removalTimeoutMs ?? LAUNCHD_REMOVAL_TIMEOUT_MS,
      options.runResult,
      sleep,
    ).catch((error) => errors.push(error));
    await rm(options.launchAgentPath, { force: true }).catch((error) => errors.push(error));
    if (hadPrevious) {
      await rename(previousPlist, options.launchAgentPath).catch((error) => errors.push(error));
    }
    if (beforeBootstrap) await beforeBootstrap().catch((error) => errors.push(error));
    if (hadPrevious) {
      await options.run(["/bin/launchctl", "bootstrap", domain, options.launchAgentPath])
        .catch((error) => errors.push(error));
    }
    if (errors.length > 0) throw new AggregateError(errors, "launch agent rollback failed");
  };

  try {
    await options.runResult(["/bin/launchctl", "bootout", service]);
    await waitForLaunchServiceRemoval(
      service,
      options.removalTimeoutMs ?? LAUNCHD_REMOVAL_TIMEOUT_MS,
      options.runResult,
      sleep,
    );
    await options.run(["/bin/launchctl", "bootstrap", domain, options.launchAgentPath]);
  } catch (error) {
    try {
      await restore();
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "launch agent install and rollback both failed");
    }
    throw error;
  }

  return {
    async commit() {
      if (settled) return;
      if (hadPrevious) await rm(previousPlist, { force: true });
      settled = true;
    },
    rollback: restore,
  };
}

function launchAgentPlist(executable: string, args: string[], appDir: string, launchLabel: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(launchLabel)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(executable)}</string>
${args.map((argument) => `    <string>${xml(argument)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(appDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ExitTimeOut</key>
  <integer>${LAUNCHD_EXIT_TIMEOUT_SECONDS}</integer>
  <key>StandardOutPath</key>
  <string>${xml(join(appDir, "proxy.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(appDir, "proxy.log"))}</string>
</dict>
</plist>
`;
}

async function waitForLaunchServiceRemoval(
  service: string,
  timeoutMs: number,
  runResult: RunResult,
  sleep: (milliseconds: number) => Promise<void>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await runResult(["/bin/launchctl", "print", service]) !== 0) return;
    await sleep(100);
  }
  throw new Error(`timed out removing launchd service ${service}`);
}

function uniqueSuffix(): string {
  return `${process.pid}-${crypto.randomUUID()}`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
