import { describe, expect, test } from "bun:test";
import { ProxyKeyStore, validBearer } from "../src/security/keychain.ts";

describe("proxy authentication", () => {
  test("requires an exact bearer token", () => {
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "Bearer secret" } }), "secret")).toBe(true);
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "Bearer secreu" } }), "secret")).toBe(false);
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
});
