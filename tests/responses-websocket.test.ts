import { describe, expect, test } from "bun:test";
import { ResponsesWebSocketPool, type WebSocketFactory, type WebSocketLike } from "../src/responses-websocket.ts";
import { CodexUpstream } from "../src/upstream.ts";

class FakeSocket extends EventTarget implements WebSocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];

  constructor(
    private readonly respond: (socket: FakeSocket, body: Record<string, unknown>) => void,
    autoOpen = true,
  ) {
    super();
    if (autoOpen) queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string): void {
    const body = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(body);
    this.respond(this, body);
  }

  emit(value: Record<string, unknown>): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }

  close(): void {
    this.readyState = 3;
  }

  terminate(): void {
    this.readyState = 3;
  }
}

describe("Responses websocket transport", () => {
  test("reuses a conversation when upstream output contains response-only metadata", async () => {
    const sockets: FakeSocket[] = [];
    const turnStates: string[] = [];
    const turns = [
      { id: "resp_1", text: "first" },
      { id: "resp_2", text: "second" },
    ];
    const factory: WebSocketFactory = () => {
      const socket = new FakeSocket((current) => {
        const turn = turns[current.sent.length - 1]!;
        current.emit({ type: "response.metadata", headers: { "x-codex-turn-state": "sticky" } });
        current.emit({
          type: "response.output_item.done",
          item: {
            id: `msg_${current.sent.length}`,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: turn.text, annotations: [], logprobs: [] }],
          },
        });
        current.emit({ type: "response.completed", response: { id: turn.id, status: "completed" } });
      });
      sockets.push(socket);
      return socket;
    };
    const pool = new ResponsesWebSocketPool("wss://example.test/responses", factory);
    const base = {
      key: "conversation",
      headers: { authorization: "Bearer token" },
      authKey: "account\0token",
      turnState: null,
      useResponsesLite: true,
      signal: undefined,
      onTurnState: (value: string) => { turnStates.push(value); },
    };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
    const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: "first" }] };
    const first = await pool.start({
      ...base,
      body: { model: "gpt-test", stream: true, tool_choice: "auto", parallel_tool_calls: true, input: [user] },
    });
    expect(first).not.toBeNull();
    await first!.text();

    const second = await pool.start({
      ...base,
      body: {
        model: "gpt-test",
        stream: true,
        tool_choice: "auto",
        parallel_tool_calls: true,
        input: [user, assistant, { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }],
      },
    });
    await second!.text();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.sent[0]!.type).toBe("response.create");
    expect((sockets[0]!.sent[0]!.client_metadata as any).ws_request_header_x_openai_internal_codex_responses_lite).toBe("true");
    expect(sockets[0]!.sent[1]!.previous_response_id).toBe("resp_1");
    expect(sockets[0]!.sent[1]!.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ]);
    expect(turnStates).toEqual(["sticky", "sticky"]);
  });

  test("rotates an idle websocket before the upstream absolute lifetime", async () => {
    let now = 0;
    const sockets: FakeSocket[] = [];
    const factory: WebSocketFactory = () => {
      const socketIndex = sockets.length;
      const socket = new FakeSocket((current) => {
        current.emit({ type: "response.completed", response: { id: `resp_${socketIndex}`, status: "completed" } });
      });
      sockets.push(socket);
      return socket;
    };
    const pool = new ResponsesWebSocketPool("wss://example.test/responses", factory, () => now);
    const base = {
      key: "conversation",
      headers: { authorization: "Bearer token" },
      authKey: "account\0token",
      turnState: null,
      useResponsesLite: false,
      signal: undefined,
      onTurnState: undefined,
    };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
    const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: "first" }] };
    await (await pool.start({ ...base, body: { model: "gpt-test", stream: true, input: [user] } }))!.text();
    now = 29 * 60 * 1_000;
    await (await pool.start({ ...base, body: { model: "gpt-test", stream: true, input: [user] } }))!.text();
    now = 54 * 60 * 1_000;
    await (await pool.start({ ...base, body: { model: "gpt-test", stream: true, input: [user] } }))!.text();

    now = 55 * 60 * 1_000;
    await (await pool.start({
      ...base,
      body: { model: "gpt-test", stream: true, input: [user, assistant] },
    }))!.text();

    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.readyState).toBe(3);
    expect(sockets[1]!.sent[0]!.previous_response_id).toBeUndefined();
    expect(sockets[1]!.sent[0]!.input).toEqual([user, assistant]);
  });

  test("falls back instead of opening duplicate sockets while a conversation connects", async () => {
    const sockets: FakeSocket[] = [];
    const factory: WebSocketFactory = () => {
      const socket = new FakeSocket((current) => {
        current.emit({ type: "response.completed", response: { id: "resp", status: "completed" } });
      });
      sockets.push(socket);
      return socket;
    };
    const pool = new ResponsesWebSocketPool("wss://example.test/responses", factory);
    const request = {
      key: "conversation",
      body: { model: "gpt-test", input: [], stream: true },
      headers: { authorization: "Bearer token" },
      authKey: "account\0token",
      turnState: null,
      useResponsesLite: false,
      signal: undefined,
      onTurnState: undefined,
    };
    const first = pool.start(request);
    expect(await pool.start(request)).toBeNull();
    await (await first)!.text();
    expect(sockets).toHaveLength(1);
  });

  test("closes retained and connecting sockets during shutdown", async () => {
    const sockets: FakeSocket[] = [];
    let open = true;
    const factory: WebSocketFactory = () => {
      const socket = new FakeSocket((current) => {
        current.emit({ type: "response.completed", response: { id: "resp", status: "completed" } });
      }, open);
      sockets.push(socket);
      return socket;
    };
    const request = {
      key: "conversation",
      body: { model: "gpt-test", input: [], stream: true },
      headers: { authorization: "Bearer token" },
      authKey: "account\0token",
      turnState: null,
      useResponsesLite: false,
      signal: undefined,
      onTurnState: undefined,
    };
    const pool = new ResponsesWebSocketPool("wss://example.test/responses", factory);
    await (await pool.start(request))!.text();
    expect(sockets[0]!.readyState).toBe(1);
    pool.close();
    expect(sockets[0]!.readyState).toBe(3);
    expect(await pool.start(request)).toBeNull();

    open = false;
    const connectingPool = new ResponsesWebSocketPool("wss://example.test/responses", factory);
    const connecting = connectingPool.start({ ...request, key: "connecting" });
    connectingPool.close();
    expect(await connecting).toBeNull();
    expect(sockets[1]!.readyState).toBe(3);
  });

  test("uses terminal response output when item-done events are absent", async () => {
    let socket!: FakeSocket;
    const assistant = { type: "message", role: "assistant", content: [{ type: "output_text", text: "first" }] };
    const factory: WebSocketFactory = () => {
      socket = new FakeSocket((current) => {
        const first = current.sent.length === 1;
        current.emit({
          type: "response.completed",
          response: { id: first ? "resp_1" : "resp_2", status: "completed", output: first ? [assistant] : [] },
        });
      });
      return socket;
    };
    const pool = new ResponsesWebSocketPool("wss://example.test/responses", factory);
    const base = {
      key: "conversation",
      headers: { authorization: "Bearer token" },
      authKey: "account\0token",
      turnState: null,
      useResponsesLite: false,
      signal: undefined,
      onTurnState: undefined,
    };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
    await (await pool.start({ ...base, body: { model: "gpt-test", stream: true, input: [user] } }))!.text();
    await (await pool.start({
      ...base,
      body: {
        model: "gpt-test",
        stream: true,
        input: [user, assistant, { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }],
      },
    }))!.text();
    expect(socket.sent[1]!.previous_response_id).toBe("resp_1");
    expect(socket.sent[1]!.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ]);
  });

  test("uses the current websocket handshake contract without HTTP beta leakage", async () => {
    let socket: FakeSocket | null = null;
    let websocketOptions: Bun.WebSocketOptions | null = null;
    let fetchCalls = 0;
    const factory: WebSocketFactory = (_url, options) => {
      websocketOptions = options;
      socket = new FakeSocket((current) => {
        current.emit({ type: "response.completed", response: { id: "resp", status: "completed" } });
      });
      return socket;
    };
    const auth = {
      freshSnapshot: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }),
      refreshAfterUnauthorized: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }),
    } as any;
    const upstream = new CodexUpstream(auth, {
      fetchFn: async () => { fetchCalls += 1; return new Response("http", { status: 200 }); },
      webSocketFactory: factory,
    });
    const response = await upstream.start({
      body: { model: "gpt-test", input: [], stream: true, tool_choice: "auto" },
      promptCacheKey: "conversation",
      installationId: "installation",
    });
    await response.text();
    const headers = websocketOptions!.headers as Record<string, string>;
    expect(fetchCalls).toBe(0);
    expect(headers["openai-beta"]).toBe("responses_websockets=2026-02-06");
    expect(headers.originator).toBe("cursor_codex_local");
    expect(socket!.sent).toHaveLength(1);
  });

  test("uses websocket by dropping only implicit cache controls", async () => {
    const sockets: FakeSocket[] = [];
    const httpBodies: any[] = [];
    const diagnostics: any[] = [];
    const factory: WebSocketFactory = () => {
      const socket = new FakeSocket((current) => {
        current.emit({ type: "response.completed", response: { id: "resp", status: "completed" } });
      });
      sockets.push(socket);
      return socket;
    };
    const auth = {
      freshSnapshot: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }),
      refreshAfterUnauthorized: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }),
    } as any;
    const upstream = new CodexUpstream(auth, {
      fetchFn: async (_url, init) => {
        httpBodies.push(JSON.parse(String(init?.body)));
        return new Response("http", { status: 200 });
      },
      webSocketFactory: factory,
    });
    const response = await upstream.start({
      body: {
        model: "gpt-5.6",
        input: [],
        stream: true,
        tool_choice: "auto",
        prompt_cache_key: "conversation",
        prompt_cache_options: { mode: "implicit", ttl: "30m" },
      },
      promptCacheKey: "implicit",
      installationId: "installation",
      onDiagnostics: (value) => diagnostics.push(value),
    });
    await response.text();
    expect(httpBodies).toHaveLength(0);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.sent[0]!.prompt_cache_options).toBeUndefined();
    expect(sockets[0]!.sent[0]!.prompt_cache_key).toBe("conversation");
    expect(diagnostics).toEqual([{
      transport: "websocket",
      cacheMode: "key-only",
      cacheFallback: true,
      responsesLite: false,
      turnStateReused: false,
    }]);

    for (const [promptCacheKey, body] of [
      ["explicit", {
        model: "gpt-5.6",
        input: [],
        stream: true,
        prompt_cache_options: { mode: "explicit" },
      }],
      ["breakpoint", {
        model: "gpt-5.6",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi", prompt_cache_breakpoint: { mode: "explicit" } }] }],
        stream: true,
      }],
      ["retention", {
        model: "gpt-5.5",
        input: [],
        stream: true,
        prompt_cache_retention: "24h",
      }],
    ] as const) {
      await (await upstream.start({ body, promptCacheKey, installationId: "installation" })).text();
    }
    expect(sockets).toHaveLength(1);
    expect(httpBodies).toHaveLength(3);
    expect(httpBodies[0]!.prompt_cache_options).toEqual({ mode: "explicit" });
    expect(httpBodies[1]!.input[0].content[0].prompt_cache_breakpoint).toEqual({ mode: "explicit" });
    expect(httpBodies[2]!.prompt_cache_retention).toBe("24h");
    upstream.close();
  });

  test("opens a fresh websocket without cooldown after an incomplete response", async () => {
    const sockets: FakeSocket[] = [];
    const factory: WebSocketFactory = () => {
      const index = sockets.length;
      const socket = new FakeSocket((current) => {
        current.emit(index === 0
          ? { type: "response.incomplete", response: { id: "resp_1", status: "incomplete" } }
          : { type: "response.completed", response: { id: "resp_2", status: "completed" } });
      });
      sockets.push(socket);
      return socket;
    };
    const pool = new ResponsesWebSocketPool("wss://example.test/responses", factory);
    const request = {
      key: "conversation",
      body: { model: "gpt-test", stream: true, input: [] },
      headers: { authorization: "Bearer token" },
      authKey: "account\0token",
      turnState: null,
      useResponsesLite: false,
      signal: undefined,
      onTurnState: undefined,
    };
    await (await pool.start(request))!.text();
    const next = await pool.start(request);
    expect(next).not.toBeNull();
    await next!.text();
    expect(sockets).toHaveLength(2);
    pool.close();
  });

  test("falls back to HTTP after a websocket terminal failure", async () => {
    let fetchCalls = 0;
    const factory: WebSocketFactory = () => new FakeSocket((current) => {
      current.emit({ type: "response.failed", response: { error: { code: "server_overloaded", message: "busy" } } });
    });
    const auth = {
      freshSnapshot: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }),
      refreshAfterUnauthorized: async () => ({ accessToken: "token", accountId: "account", expiresAt: null }),
    } as any;
    const upstream = new CodexUpstream(auth, {
      fetchFn: async () => { fetchCalls += 1; return new Response("http", { status: 200 }); },
      webSocketFactory: factory,
    });
    const request = {
      body: { model: "gpt-test", input: [], stream: true, tool_choice: "auto" },
      promptCacheKey: "conversation",
      installationId: "installation",
    };
    expect(await (await upstream.start(request)).text()).toContain("response.failed");
    expect(await (await upstream.start(request)).text()).toBe("http");
    expect(fetchCalls).toBe(1);
  });
});
