import { describe, expect, test } from "bun:test";
import {
  ProviderCredentialStore,
  ProxyKeyStore,
  providerCredentialAccount,
  validBearer,
  type CommandRunner,
} from "../src/security/keychain.ts";

describe("proxy authentication", () => {
  test("requires an exact bearer token", () => {
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "Bearer secret" } }), "secret")).toBe(true);
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "bEaReR secret" } }), "secret")).toBe(true);
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "Bearer secreu" } }), "secret")).toBe(false);
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "Bearer secret extra" } }), "secret")).toBe(false);
    expect(validBearer(new Request("http://localhost"), "secret")).toBe(false);
  });

  test("creates a 256-bit Keychain secret when absent", async () => {
    const calls: Array<{ args: string[]; stdin: string | undefined }> = [];
    let stored: string | null = null;
    const store = new ProxyKeyStore({ runner: async (_command, args, stdin) => {
      calls.push({ args, stdin });
      if (args[0] === "find-generic-password") {
        return stored
          ? { exitCode: 0, stdout: `${stored}\n`, stderr: "" }
          : { exitCode: 44, stdout: "", stderr: "" };
      }
      stored = stdin?.match(/ -w "([^"]+)"/)?.[1] ?? null;
      return { exitCode: 0, stdout: "", stderr: "" };
    } });
    const result = await store.getOrCreate();
    expect(result.created).toBe(true);
    expect(Buffer.from(result.key, "base64url")).toHaveLength(32);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => !call.args.includes(result.key))).toBeTrue();
    expect(calls[1]!.args).toEqual(["-i"]);
    expect(calls[1]!.stdin).toContain(` -w "${result.key}"`);
    expect(stored as string | null).toBe(result.key);
  });

  test("fails closed when Keychain readback differs", async () => {
    let reads = 0;
    const store = new ProxyKeyStore({ runner: async (_command, args) => {
      if (args[0] === "find-generic-password") {
        reads += 1;
        return reads === 1
          ? { exitCode: 44, stdout: "", stderr: "" }
          : { exitCode: 0, stdout: "different\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    } });
    await expect(store.getOrCreate()).rejects.toThrow("Could not verify");
  });

  test("rotates and idempotently deletes only its configured Keychain item", async () => {
    let stored: string | null = "old-key";
    const calls: string[][] = [];
    const store = new ProxyKeyStore({ service: "PROJECT_PROXY", account: "tester", runner: async (_command, args, stdin) => {
      calls.push(args);
      if (args[0] === "find-generic-password") {
        return stored ? { exitCode: 0, stdout: `${stored}\n`, stderr: "" } : { exitCode: 44, stdout: "", stderr: "" };
      }
      if (args[0] === "delete-generic-password") {
        if (!stored) return { exitCode: 44, stdout: "", stderr: "" };
        stored = null;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      stored = stdin?.match(/ -w "([^"]+)"/)?.[1] ?? null;
      return { exitCode: 0, stdout: "", stderr: "" };
    } });
    const rotated = await store.rotate();
    expect(rotated).not.toBe("old-key");
    expect(await store.delete()).toBeTrue();
    expect(await store.delete()).toBeFalse();
    expect(calls.find((args) => args[0] === "delete-generic-password")).toEqual([
      "delete-generic-password", "-s", "PROJECT_PROXY", "-a", "tester",
    ]);
  });

  test("reports precise Keychain deletion failures", async () => {
    const store = new ProxyKeyStore({ runner: async () => ({ exitCode: 36, stdout: "", stderr: "keychain is locked" }) });
    await expect(store.delete()).rejects.toThrow("delete the proxy key from macOS Keychain (security exited 36: keychain is locked)");
  });
});

describe("provider credential Keychain storage", () => {
  test("derives a fixed account, writes through security stdin, and verifies readback", async () => {
    const providerId = "00000000-0000-4000-8000-000000000001";
    const credentialId = "00000000-0000-4000-8000-000000000002";
    let stored: string | null = null;
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const runner: CommandRunner = async (_command, args, stdin) => {
      calls.push({ args, ...(stdin === undefined ? {} : { stdin }) });
      if (args[0] === "find-generic-password") {
        return { exitCode: stored ? 0 : 44, stdout: stored ? `${stored}\n` : "", stderr: "" };
      }
      if (args[0] === "-i") {
        stored = "top-secret";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "delete-generic-password") {
        stored = null;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      throw new Error("unexpected command");
    };
    const store = new ProviderCredentialStore({ runner });
    await store.set(providerId, credentialId, "top-secret");
    expect(calls[0]!.args).toEqual(["-i"]);
    expect(calls[0]!.stdin).toContain("top-secret");
    expect(calls.flatMap((call) => call.args)).not.toContain("top-secret");
    expect(providerCredentialAccount(providerId, credentialId)).toBe(`${providerId}:${credentialId}`);
    expect(await store.delete(providerId, credentialId)).toBe(true);
  });
});
