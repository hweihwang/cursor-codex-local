import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitInstallation,
  installLaunchAgent,
  persistentRunArguments,
  persistentRunArgumentsFromProgramArguments,
  rollbackInstallation,
  type InstallLaunchAgentOptions,
  verifyArtifactDigests,
  vsixBuildId,
} from "../scripts/activation.ts";
import { checkSourceRelease } from "../scripts/build-identity.ts";
import { replaceDirectory } from "../scripts/build.ts";
import { parseBuildManifest, type BuildManifest } from "../src/build-id.ts";
import { installCliSymlink } from "../src/commands.ts";
import { main, parseConfig, stopServerGracefully } from "../src/main.ts";
import { activationNoReadyReason, waitForRuntime } from "../scripts/activate.ts";

let directory: string | null = null;

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = null;
});

describe("release transactions", () => {
  test("restores the previous installation and removes a failed first installation", async () => {
    directory = await makeDirectory();
    const install = join(directory, "current");
    const staged = join(directory, "staged");
    await mkdir(install);
    await writeFile(join(install, "version"), "old");
    await mkdir(staged);
    await writeFile(join(staged, "version"), "new");

    const previous = await commitInstallation(staged, install);
    expect(await readFile(join(install, "version"), "utf8")).toBe("new");
    await rollbackInstallation(previous, install);
    expect(await readFile(join(install, "version"), "utf8")).toBe("old");

    const first = join(directory, "first");
    await mkdir(first);
    await writeFile(join(first, "version"), "new");
    expect(await commitInstallation(first, install + "-first")).toBeNull();
    await rollbackInstallation(null, install + "-first");
    expect(await Bun.file(install + "-first").exists()).toBeFalse();
  });

  test("restores a build destination when the final directory swap fails", async () => {
    directory = await makeDirectory();
    const destination = join(directory, "dist");
    await mkdir(destination);
    await writeFile(join(destination, "artifact"), "old");
    await expect(replaceDirectory(join(directory, "missing"), destination)).rejects.toThrow();
    expect(await readFile(join(destination, "artifact"), "utf8")).toBe("old");
  });

  test("restores the previous plist after a later activation failure", async () => {
    directory = await makeDirectory();
    const launchAgentPath = join(directory, "LaunchAgents", "local.test.plist");
    await mkdir(join(directory, "LaunchAgents"));
    await writeFile(launchAgentPath, "old plist");
    const events: string[] = [];
    const options = fakeLaunchOptions(directory, launchAgentPath, events);

    const transaction = await installLaunchAgent("/new/bin", ["--model", "new"], options);
    expect(await readFile(launchAgentPath, "utf8")).toContain("/new/bin");
    await transaction.rollback(async () => {
      events.push("restore-install");
    });
    expect(await readFile(launchAgentPath, "utf8")).toBe("old plist");
    expect(events).toEqual(["bootstrap:new", "restore-install", "bootstrap:old"]);
  });

  test("removes a first-install plist when activation fails", async () => {
    directory = await makeDirectory();
    const launchAgentPath = join(directory, "LaunchAgents", "local.test.plist");
    const events: string[] = [];
    const transaction = await installLaunchAgent(
      "/new/bin",
      [],
      fakeLaunchOptions(directory, launchAgentPath, events),
    );
    await transaction.rollback();
    expect(await Bun.file(launchAgentPath).exists()).toBeFalse();
    expect(events).toEqual(["bootstrap:new"]);
  });

  test("restores the previous service when new bootstrap fails", async () => {
    directory = await makeDirectory();
    const launchAgentPath = join(directory, "LaunchAgents", "local.test.plist");
    await mkdir(join(directory, "LaunchAgents"));
    await writeFile(launchAgentPath, "old plist");
    const events: string[] = [];
    const options = fakeLaunchOptions(directory, launchAgentPath, events);
    const baseRun = options.run;
    options.run = async (command) => {
      if (command[1] === "bootstrap" && (await readFile(launchAgentPath, "utf8")).includes("/new/bin")) {
        events.push("bootstrap:new-failed");
        throw new Error("injected bootstrap failure");
      }
      await baseRun(command);
    };

    await expect(installLaunchAgent("/new/bin", [], options)).rejects.toThrow("injected bootstrap failure");
    expect(await readFile(launchAgentPath, "utf8")).toBe("old plist");
    expect(events).toEqual(["bootstrap:new-failed", "bootstrap:old"]);
  });

  test("accepts only supported persistent run options", () => {
    expect(persistentRunArguments([
      "--verbose",
      "--tunnel-id", "id",
      "--tunnel-url", "https://example.com",
      "--model", "ccl-gpt",
    ])).toEqual([
      "--verbose",
      "--tunnel-id", "id",
      "--tunnel-url", "https://example.com",
    ]);
    expect(() => persistentRunArguments(["--model"])).toThrow("--model requires a value");
    expect(() => persistentRunArguments(["--port", "12x"])).toThrow("integer syntax");
    expect(() => persistentRunArguments(["--verbose", "--verbose"])).toThrow("duplicate activation option");
    expect(() => persistentRunArguments(["--unknown"])).toThrow("unsupported activation option");
    expect(persistentRunArgumentsFromProgramArguments([
      "/old/cursor-codex-local",
      "--tunnel-id", "id",
      "--tunnel-url", "https://example.com",
    ])).toEqual([
      "--tunnel-id", "id",
      "--tunnel-url", "https://example.com",
    ]);
    expect(persistentRunArgumentsFromProgramArguments({ ProgramArguments: [] })).toEqual([]);
  });

  test("new LaunchAgents strip removed behavior flags and allow the bounded drain timeout", async () => {
    directory = await makeDirectory();
    const launchAgentPath = join(directory, "LaunchAgents", "local.test.plist");
    const transaction = await installLaunchAgent("/new/bin", persistentRunArguments([
      "--model", "old-model", "--effort", "max", "--no-web-search", "--verbose",
    ]), fakeLaunchOptions(directory, launchAgentPath, []));
    try {
      const plist = await readFile(launchAgentPath, "utf8");
      expect(plist).toContain("<key>ExitTimeOut</key>\n  <integer>15</integer>");
      expect(plist).toContain("--verbose");
      expect(plist).not.toContain("--model");
      expect(plist).not.toContain("--effort");
      expect(plist).not.toContain("--no-web-search");
    } finally {
      await transaction.commit();
    }
  });

  test("strictly validates run option syntax and command arity", async () => {
    expect(parseConfig(["--port", "65535"]).port).toBe(65535);
    for (const port of ["12x", "1.5", "-1", "65536"]) {
      expect(() => parseConfig(["--port", port])).toThrow("integer syntax");
    }
    expect(() => parseConfig(["--verbose", "--verbose"])).toThrow("duplicate option");
    await expect(main(["models", "extra"])).rejects.toThrow("usage:");
    await expect(main(["setup", "--no-tunnel", "extra"])).rejects.toThrow("usage:");
    await expect(main(["key", "copy", "extra"])).rejects.toThrow("usage:");
  });

  test("graceful server stop forces active connections only after the drain deadline", async () => {
    const calls: boolean[] = [];
    const server = {
      stop(force = false) {
        calls.push(force);
        return Promise.resolve();
      },
    } as unknown as ReturnType<typeof Bun.serve>;
    await stopServerGracefully(server, async () => true);
    expect(calls).toEqual([false]);
    calls.length = 0;
    await stopServerGracefully(server, async () => false);
    expect(calls).toEqual([false, true]);
  });

  test("fails activation immediately with bounded provider reasons when the new daemon has no ready providers", async () => {
    const now = 1_700_000_000_000;
    const runtime = {
      buildId: "new-build",
      pid: 123,
      port: 4321,
      lastSeenAt: now,
      status: "error",
      tunnelUrl: null,
      lastError: "No providers are ready",
      providers: [{ name: "Work\nAPI", ready: false, reason: "credential is missing" }],
    };
    expect(activationNoReadyReason(runtime)).toBe("Work API: credential is missing");
    await expect(waitForRuntime("new-build", 10_000, {
      readRuntime: async () => runtime,
      now: () => now,
      processAlive: () => true,
      sleep: async () => { throw new Error("should not wait"); },
    })).rejects.toThrow("activated proxy has no ready providers: Work API: credential is missing");
    expect(activationNoReadyReason({
      ...runtime,
      providers: [{ name: "Ready", ready: true, reason: null }],
    })).toBeNull();
  });

  test("accepts a healthy first install with no configured providers", async () => {
    const now = 1_700_000_000_000;
    const runtime = {
      buildId: "new-build",
      pid: 123,
      port: 4321,
      lastSeenAt: now,
      status: "error",
      tunnelUrl: null,
      lastError: "No providers are ready: no providers are configured",
      providers: [],
    };
    expect(activationNoReadyReason(runtime)).toBeNull();
    await expect(waitForRuntime("new-build", 10_000, {
      readRuntime: async () => runtime,
      now: () => now,
      processAlive: () => true,
      sleep: async () => { throw new Error("should not wait"); },
    })).resolves.toEqual(runtime);
  });

  test("verifies artifact hashes and the embedded VSIX build identity", async () => {
    directory = await makeDirectory();
    const buildId = "a".repeat(64);
    const cli = join(directory, "cursor-codex-local");
    const packageRoot = join(directory, "package");
    const extension = join(packageRoot, "extension");
    const vsix = join(directory, "cursor-codex-local-helper.vsix");
    await mkdir(extension, { recursive: true });
    await writeFile(cli, "compiled-cli");
    await writeFile(join(extension, "package.json"), JSON.stringify({ cursorCodexLocalBuildId: buildId }));
    await runCommand(["/usr/bin/zip", "-q", "-r", vsix, "."], packageRoot);
    const manifest: BuildManifest = {
      schemaVersion: 2,
      buildId,
      builtAt: "2026-07-27T00:00:00.000Z",
      bunVersion: Bun.version,
      gitCommit: "b".repeat(40),
      dirty: true,
      target: { platform: "darwin", arch: "arm64", minimumOsVersion: "13.0" },
      artifacts: {
        cli: { file: "cursor-codex-local", sha256: await digest(cli) },
        vsix: { file: "cursor-codex-local-helper.vsix", sha256: await digest(vsix) },
      },
    };
    expect(parseBuildManifest(manifest)).toEqual(manifest);
    expect(parseBuildManifest({
      ...manifest,
      artifacts: { ...manifest.artifacts, cli: { ...manifest.artifacts.cli, sha256: "bad" } },
    })).toBeNull();
    await expect(verifyArtifactDigests(manifest, directory)).resolves.toBeUndefined();
    expect(await vsixBuildId(vsix)).toBe(buildId);
    await writeFile(cli, "tampered");
    await expect(verifyArtifactDigests(manifest, directory)).rejects.toThrow("SHA-256");
  });

  test("installs a CLI symlink without overwriting collisions", async () => {
    directory = await makeDirectory();
    const executable = join(directory, "current", "cursor-codex-local");
    const link = join(directory, "bin", "cursor-codex-local");
    await mkdir(join(directory, "current"));
    await writeFile(executable, "binary");
    expect((await installCliSymlink(executable, link)).status).toBe("installed");
    expect((await installCliSymlink(executable, link)).status).toBe("existing");
    await rm(link);
    await writeFile(link, "another program");
    expect((await installCliSymlink(executable, link)).status).toBe("collision");
    expect(await readFile(link, "utf8")).toBe("another program");
  });

  test("allows only clean canonical source releases", async () => {
    directory = await makeDirectory();
    await writeFile(join(directory, "package.json"), JSON.stringify({
      packageManager: "bun@1.3.14",
      engines: { bun: "1.3.14" },
    }));
    await runCommand(["/usr/bin/git", "init", "-q"], directory);
    await runCommand(["/usr/bin/git", "remote", "add", "origin", "git@github.com:hweihwang/cursor-codex-local.git"], directory);
    await runCommand(["/usr/bin/git", "add", "package.json"], directory);
    await runCommand([
      "/usr/bin/git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit", "-q", "-m", "initial",
    ], directory);
    await expect(checkSourceRelease(directory, "1.3.14")).resolves.toBeUndefined();
    await writeFile(join(directory, "dirty.txt"), "dirty");
    await expect(checkSourceRelease(directory, "1.3.14")).rejects.toThrow("clean Git worktree");
  });
});

async function makeDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "cursor-codex-local-activation-"));
}

function fakeLaunchOptions(
  root: string,
  launchAgentPath: string,
  events: string[],
): InstallLaunchAgentOptions {
  let servicePresent = true;
  return {
    appDir: join(root, "app"),
    launchAgentPath,
    launchLabel: "local.test",
    uid: 501,
    removalTimeoutMs: 100,
    sleep: async () => {},
    runResult: async (command) => {
      if (command[1] === "bootout") {
        servicePresent = false;
        return 0;
      }
      if (command[1] === "print") return servicePresent ? 0 : 1;
      return 0;
    },
    run: async (command) => {
      if (command[0] === "/usr/bin/plutil") return;
      if (command[1] === "bootstrap") {
        const contents = await readFile(launchAgentPath, "utf8");
        events.push(`bootstrap:${contents.includes("/new/bin") ? "new" : "old"}`);
        servicePresent = true;
      }
    },
  };
}

async function digest(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function runCommand(command: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [exitCode, , stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`${command.join(" ")} failed: ${stderr.trim() || `exit ${exitCode}`}`);
}
