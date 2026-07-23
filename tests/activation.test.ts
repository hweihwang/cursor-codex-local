import { afterEach, describe, expect, test } from "bun:test";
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
} from "../scripts/activation.ts";
import { replaceDirectory } from "../scripts/build.ts";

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
      "--model", "ccl-gpt",
    ]);
    expect(() => persistentRunArguments(["--model"])).toThrow("--model requires a value");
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
