import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  await writeFile(path, JSON.stringify({ custom: "preserve", tokens: { access_token: accessToken, refresh_token: "refresh-1", id_token: jwt(9999999999) } }));
  return path;
}

describe("Codex auth", () => {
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
});
