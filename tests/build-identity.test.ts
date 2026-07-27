import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { assertSupportedBunVersion } from "../scripts/build-identity.ts";
import { APP_VERSION } from "../src/constants.ts";

const dirs: string[] = [];

afterEach(async () => Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));

describe("build identity", () => {
  test("uses package.json as the application version source", () => {
    expect(APP_VERSION).toBe(packageJson.version);
  });

  test("requires one exact Bun version across package metadata and the builder", async () => {
    const root = await mkdtemp(join(tmpdir(), "ccl-build-identity-"));
    dirs.push(root);
    await writeFile(join(root, "package.json"), JSON.stringify({
      packageManager: "bun@1.3.14",
      engines: { bun: "1.3.14" },
    }));
    await expect(assertSupportedBunVersion(root, "1.3.14")).resolves.toBeUndefined();
    await expect(assertSupportedBunVersion(root, "1.4.0")).rejects.toThrow("requires exactly 1.3.14");
  });
});
