import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexAuth } from "../src/auth/codex-auth.ts";

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));

function jwt(exp: number, account = "account-1"): string {
  const header = Buffer.from("{}").toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp, "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url");
  return `${header}.${payload}.signature`;
}

async function fixture(accessToken: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ccl-auth-"));
  dirs.push(dir);
  const path = join(dir, "auth.json");
  await writeFile(path, JSON.stringify({ custom: "preserve", tokens: { access_token: accessToken, refresh_token: "refresh-1", id_token: jwt(9999999999) } }), { mode: 0o600 });
  return path;
}

describe("Codex auth", () => {
  test("derives distinct refresh locks from distinct auth paths", () => {
    const firstPath = "/profiles/personal/auth.json";
    const secondPath = "/profiles/work/auth.json";
    const first = new CodexAuth({ path: firstPath }) as unknown as { lockPath: string };
    const second = new CodexAuth({ path: secondPath }) as unknown as { lockPath: string };
    expect(first.lockPath).toBe(`${firstPath}.cursor-codex-local.refresh.lock`);
    expect(second.lockPath).toBe(`${secondPath}.cursor-codex-local.refresh.lock`);
    expect(first.lockPath).not.toBe(second.lockPath);
  });

  test("repairs over-permissive credential file modes before reading", async () => {
    const path = await fixture(jwt(9999999999));
    await chmod(path, 0o644);
    await new CodexAuth({ path }).snapshot();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("rejects credential-file symlinks", async () => {
    const path = await fixture(jwt(9999999999));
    const linked = `${path}.link`;
    await symlink(path, linked);
    await expect(new CodexAuth({ path: linked }).snapshot()).rejects.toThrow("securely open");
  });

  test("coalesces an expired-token refresh and preserves unknown fields", async () => {
    const path = await fixture(jwt(1));
    let calls = 0;
    const auth = new CodexAuth({
      path,
      now: () => 2_000,
      fetchFn: async () => {
        calls += 1;
        await Bun.sleep(5);
        return Response.json({ access_token: jwt(9999999999), refresh_token: "refresh-2" });
      },
    });
    const [first, second] = await Promise.all([auth.freshSnapshot(), auth.freshSnapshot()]);
    expect(calls).toBe(1);
    expect(first.accessToken).toBe(second.accessToken);
    const stored = JSON.parse(await readFile(path, "utf8"));
    expect(stored.custom).toBe("preserve");
    expect(stored.tokens.refresh_token).toBe("refresh-2");
  });

  test("reuses a token replaced by another process after 401", async () => {
    const old = jwt(9999999999);
    const path = await fixture(old);
    let calls = 0;
    const auth = new CodexAuth({ path, fetchFn: async () => { calls += 1; return new Response(null, { status: 500 }); } });
    await auth.snapshot();
    const newer = jwt(9999999998, "account-2");
    await writeFile(path, JSON.stringify({ tokens: { access_token: newer, refresh_token: "new-refresh", account_id: "account-2" } }));
    const result = await auth.refreshAfterUnauthorized(old);
    expect(result.accessToken).toBe(newer);
    expect(calls).toBe(0);
  });

  test("serializes refreshes across independent proxy auth instances", async () => {
    const path = await fixture(jwt(1));
    let calls = 0;
    const fetchFn = async () => {
      calls += 1;
      await Bun.sleep(20);
      return Response.json({ access_token: jwt(9999999999), refresh_token: "refresh-2" });
    };
    const first = new CodexAuth({ path, now: () => 2_000, fetchFn });
    const second = new CodexAuth({ path, now: () => 2_000, fetchFn });
    const snapshots = await Promise.all([first.freshSnapshot(), second.freshSnapshot()]);
    expect(calls).toBe(1);
    expect(snapshots[0].accessToken).toBe(snapshots[1].accessToken);
  });

  test("adopts credentials rotated while a refresh request fails", async () => {
    const old = jwt(1);
    const path = await fixture(old);
    const newer = jwt(9999999999, "account-2");
    const auth = new CodexAuth({
      path,
      now: () => 2_000,
      fetchFn: async () => {
        await writeFile(path, JSON.stringify({ tokens: { access_token: newer, refresh_token: "new-refresh", account_id: "account-2" } }));
        return new Response(null, { status: 400 });
      },
    });
    expect((await auth.freshSnapshot()).accessToken).toBe(newer);
  });

  test("types malformed refresh responses as retryable upstream failures", async () => {
    const path = await fixture(jwt(1));
    const auth = new CodexAuth({
      path,
      now: () => 2_000,
      fetchFn: async () => new Response("not-json", { status: 200 }),
    });
    try {
      await auth.freshSnapshot();
      throw new Error("expected malformed refresh failure");
    } catch (error) {
      expect((error as any).status).toBe(502);
      expect((error as any).type).toBe("authentication_error");
      expect((error as any).retryable).toBeTrue();
    }

    const missingTokenPath = await fixture(jwt(1));
    const missingToken = new CodexAuth({
      path: missingTokenPath,
      now: () => 2_000,
      fetchFn: async () => Response.json({ token_type: "bearer" }),
    });
    await expect(missingToken.freshSnapshot()).rejects.toMatchObject({
      status: 502,
      type: "authentication_error",
      retryable: true,
    });
  });

  test("types refresh transport and transient HTTP failures as retryable", async () => {
    const transportPath = await fixture(jwt(1));
    const transport = new CodexAuth({
      path: transportPath,
      now: () => 2_000,
      fetchFn: async () => { throw new TypeError("offline"); },
    });
    await expect(transport.freshSnapshot()).rejects.toMatchObject({
      status: 503,
      type: "authentication_error",
      retryable: true,
    });

    const responsePath = await fixture(jwt(1));
    const response = new CodexAuth({
      path: responsePath,
      now: () => 2_000,
      fetchFn: async () => new Response("unavailable", { status: 503 }),
    });
    await expect(response.freshSnapshot()).rejects.toMatchObject({
      status: 503,
      type: "authentication_error",
      retryable: true,
    });
  });
});
