import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProxyKeyStore } from "../src/security/keychain.ts";

const integrationTest = process.platform === "darwin" && process.env.CCL_KEYCHAIN_INTEGRATION === "1"
  ? test
  : test.skip;

integrationTest("creates and verifies a proxy key in a disposable Keychain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ccl-keychain-"));
  const keychain = join(directory, "integration.keychain-db");
  const password = `disposable-${crypto.randomUUID()}`;
  const service = `CURSOR_CODEX_LOCAL_INTEGRATION_${crypto.randomUUID()}`;
  const account = "integration";
  try {
    await security(["create-keychain", "-p", password, keychain]);
    await security(["unlock-keychain", "-p", password, keychain]);
    const store = new ProxyKeyStore({ service, account, keychain });
    const created = await store.getOrCreate();
    expect(created.created).toBeTrue();
    expect(Buffer.from(created.key, "base64url")).toHaveLength(32);
    expect(await store.get()).toBe(created.key);
    expect((await store.getOrCreate()).created).toBeFalse();
    const rotated = await store.rotate();
    expect(rotated).not.toBe(created.key);
    expect(await store.get()).toBe(rotated);
    expect(await store.delete()).toBeTrue();
    expect(await store.delete()).toBeFalse();
  } finally {
    await security(["delete-keychain", keychain]).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});

async function security(args: string[]): Promise<void> {
  const child = Bun.spawn(["/usr/bin/security", ...args], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exitCode !== 0) throw new Error(`disposable Keychain command failed: ${stderr.trim() || `exit ${exitCode}`}`);
}
