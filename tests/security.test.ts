import { describe, expect, test } from "bun:test";
import { ProxyKeyStore, validBearer } from "../src/security/keychain.ts";

describe("proxy authentication", () => {
  test("requires an exact bearer token", () => {
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "Bearer secret" } }), "secret")).toBe(true);
    expect(validBearer(new Request("http://localhost", { headers: { authorization: "Bearer secreu" } }), "secret")).toBe(false);
    expect(validBearer(new Request("http://localhost"), "secret")).toBe(false);
  });

  test("creates a 256-bit Keychain secret when absent", async () => {
    const calls: string[][] = [];
    const store = new ProxyKeyStore(async (_command, args) => {
      calls.push(args);
      if (args[0] === "find-generic-password") return { exitCode: 44, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const result = await store.getOrCreate();
    expect(result.created).toBe(true);
    expect(Buffer.from(result.key, "base64url")).toHaveLength(32);
    expect(calls).toHaveLength(2);
  });
});
