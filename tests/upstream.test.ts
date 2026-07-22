import { describe, expect, test } from "bun:test";
import { CodexUpstream } from "../src/upstream.ts";

const snapshot = { accessToken: "token-1", accountId: "account-1", expiresAt: null };

describe("Codex upstream", () => {
  test("aligns cache/session identity and retries once after 401", async () => {
    const requests: RequestInit[] = [];
    const auth = {
      freshSnapshot: async () => snapshot,
      refreshAfterUnauthorized: async () => ({ ...snapshot, accessToken: "token-2" }),
    } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      requests.push(init!);
      return requests.length === 1 ? new Response(null, { status: 401 }) : new Response("data: [DONE]\n\n", { status: 200 });
    });
    const response = await upstream.start({
      body: { prompt_cache_key: "conversation", input: [], stream: true },
      promptCacheKey: "conversation",
      installationId: "installation",
    });
    expect(response.status).toBe(200);
    expect(requests).toHaveLength(2);
    const headers = new Headers(requests[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer token-2");
    expect(headers.get("session_id")).toBe("conversation");
    expect(headers.get("session-id")).toBe("conversation");
    expect(headers.get("x-codex-installation-id")).toBe("installation");
  });

  test("retries explicit invalid reasoning once without poisoned content", async () => {
    const bodies: any[] = [];
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1
        ? Response.json({ error: { message: "thinking_signature_invalid" } }, { status: 400 })
        : new Response("ok", { status: 200 });
    });
    await upstream.start({
      body: { input: [{ type: "reasoning", id: "r1", encrypted_content: "gAAAA", summary: [{ text: "summary" }] }] },
      promptCacheKey: "conversation",
      installationId: "installation",
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1].input).toEqual([{ type: "reasoning", summary: [{ text: "summary" }] }]);
  });

  test("replays turn state and current turn metadata headers", async () => {
    let request: RequestInit | undefined;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      request = init;
      return new Response("ok", { status: 200 });
    });
    await upstream.start({
      body: {
        input: [],
        client_metadata: {
          session_id: "session-1",
          thread_id: "thread-1",
          "x-codex-turn-metadata": '{"turn_id":"turn-1"}',
          "x-codex-window-id": "window-1",
        },
      },
      promptCacheKey: "conversation",
      installationId: "installation",
      turnState: "sticky-1",
      useResponsesLite: true,
    });
    const headers = new Headers(request?.headers);
    expect(headers.get("x-codex-turn-state")).toBe("sticky-1");
    expect(headers.get("x-codex-turn-metadata")).toBe('{"turn_id":"turn-1"}');
    expect(headers.get("x-codex-window-id")).toBe("window-1");
    expect(headers.get("session-id")).toBe("session-1");
    expect(headers.get("session_id")).toBe("session-1");
    expect(headers.get("thread-id")).toBe("thread-1");
    expect(headers.get("x-openai-internal-codex-responses-lite")).toBe("true");
  });

  test("repairs orphan reasoning ids and clears cached state before retry", async () => {
    const bodies: any[] = [];
    let cleared = 0;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1
        ? Response.json({ error: { message: "Item with id 'rs_1' not found. Items are not persisted when store is set to false." } }, { status: 400 })
        : new Response("ok", { status: 200 });
    });
    await upstream.start({
      body: { input: [{ type: "reasoning", id: "rs_1", summary: [{ text: "summary" }] }] },
      promptCacheKey: "conversation",
      installationId: "installation",
      onInvalidReasoning: () => cleared += 1,
    });
    expect(cleared).toBe(1);
    expect(bodies[1].input).toEqual([{ type: "reasoning", summary: [{ text: "summary" }] }]);
  });

  test("falls back from unsupported implicit cache controls and remembers the endpoint capability", async () => {
    const bodies: any[] = [];
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return body.prompt_cache_options
        ? new Response("unsupported field", { status: 400 })
        : new Response("ok", { status: 200 });
    });
    const request = {
      body: {
        input: [],
        prompt_cache_key: "conversation",
        prompt_cache_options: { mode: "implicit", ttl: "30m" },
      },
      promptCacheKey: "conversation",
      installationId: "installation",
    };
    expect((await upstream.start(request)).status).toBe(200);
    expect((await upstream.start(request)).status).toBe(200);
    expect(bodies).toHaveLength(3);
    expect(bodies.map((body) => !!body.prompt_cache_options)).toEqual([true, false, false]);
    expect(bodies.every((body) => body.prompt_cache_key === "conversation")).toBeTrue();
  });

  test("does not silently discard explicit cache controls", async () => {
    let calls = 0;
    const auth = { freshSnapshot: async () => snapshot, refreshAfterUnauthorized: async () => snapshot } as any;
    const upstream = new CodexUpstream(auth, async () => {
      calls += 1;
      return new Response("unsupported field", { status: 400 });
    });
    await expect(upstream.start({
      body: { input: [], prompt_cache_options: { mode: "explicit" } },
      promptCacheKey: "conversation",
      installationId: "installation",
    })).rejects.toThrow("Codex returned HTTP 400");
    expect(calls).toBe(1);
  });
});
