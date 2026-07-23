# cursor-codex-local

Use a ChatGPT Codex subscription from Cursor's native Agent through a small authenticated OpenAI-compatible endpoint.

```text
Cursor Agent → authenticated Cloudflare tunnel → 127.0.0.1 Bun proxy → ChatGPT Codex Responses (WebSocket, HTTP fallback)
```

A bundled Cursor helper repairs Cursor's OpenAI API Key toggle while the proxy is healthy. It has no webview, OAuth access, proxy-key access, or network server.

The Chat bridge preserves Codex encrypted reasoning across Cursor tool loops with a bounded, exact-prefix replay cache. Tool-call replay is atomic, so stopping before a tool result cannot resurrect an orphan call. It also carries concise reasoning summaries, native OpenAI web search with URL citations, typed response items, current turn-routing metadata, model-specific capabilities, and detailed cache/reasoning token usage. Current Codex models keep the Responses Lite input shape without flattening Cursor's tool history.

## Scope

- macOS only.
- One local Codex account from `~/.codex/auth.json` created by `codex login`.
- Routes: `GET /health`, authenticated `GET /v1/models`, authenticated `POST /v1/chat/completions`.
- No dashboard, management API, analytics, provider switching, plaintext token database, or unauthenticated inference mode.

The ChatGPT Codex backend is unofficial and can change without notice. Use may be subject to OpenAI and Cloudflare terms.

## Build

Requirements:

- Bun 1.3.14 or a compatible 1.4 release
- `cloudflared` (`brew install cloudflared`)
- Cursor in `/Applications/Cursor.app`
- a successful `codex login`

```bash
bun install --frozen-lockfile
bun run check
```

`bun run check` runs the local regression suite, typecheck, build, ad-hoc code signing, and VSIX packaging. To exercise the real ChatGPT Codex endpoint after `codex login`, run the opt-in network test:

```bash
bun run test:live
```

To exercise first-run secret creation in a disposable macOS Keychain, run:

```bash
bun run test:keychain
```

The live test covers real Cursor-shaped implicit-cache requests over WebSocket, exact incremental continuation, modern and legacy cache handling, a dedicated HTTP/cache-fallback probe, encrypted-reasoning replay, a complete tool loop, a new user turn, injected native web search and citations, official built-in tool schemas, custom grammar tools, multimodal tool output, and detailed usage. It prints structural booleans and counts only.

Artifacts:

```text
dist/cursor-codex-local
dist/cursor-codex-local-helper.vsix
```

Keep both artifacts in the same directory so `setup` can find the helper.

## Setup and use

```bash
./dist/cursor-codex-local setup
./dist/cursor-codex-local key copy
./dist/cursor-codex-local
```

In Cursor settings:

1. Set **OpenAI Base URL** to the printed URL ending in `/v1`.
2. Paste the copied value as the OpenAI API key.
3. Add one of the printed custom model IDs. Effort-qualified aliases such as `ccl-gpt-5.6-sol-high` and `ccl-gpt-5.6-sol-max` make reasoning effort selectable in Cursor's model picker.
4. Select that custom model in Agent.

The key remains in macOS Keychain under service `CURSOR_CODEX_LOCAL_PROXY_KEY`. First-run creation is sent through `security -i` input and verified by readback; the CLI never prints the key or places it in process arguments.

Switch between routing modes:

```bash
cursor-codex-local mode local
cursor-codex-local mode builtins
```

The status-bar item offers the same switch. The helper only enforces custom API mode while the CLI heartbeat is current and the tunnel is ready.

## Commands

```text
cursor-codex-local setup
cursor-codex-local models
cursor-codex-local key copy
cursor-codex-local mode local|builtins
cursor-codex-local [--port N] [--no-tunnel]
  [--tunnel-id UUID --tunnel-url https://codex.example.com]
  [--model ID] [--effort LEVEL] [--verbose]
```

`--verbose` logs structural request information only, never prompts or credentials.

For a URL that survives restarts, create and route a Cloudflare named tunnel first, then provide its UUID and public HTTPS origin:

```bash
cloudflared tunnel create cursor-codex-local
cloudflared tunnel route dns <UUID-or-name> codex.example.com
cursor-codex-local --tunnel-id <UUID> --tunnel-url https://codex.example.com
```

Cloudflared must be able to find the named tunnel credential created by `cloudflared tunnel create`. The same values can be supplied as `CURSOR_CODEX_LOCAL_TUNNEL_ID` and `CURSOR_CODEX_LOCAL_TUNNEL_URL`.

## Operational limits

- Named tunnels keep Cursor's base URL stable and are recommended for daily use. The proxy matches a per-process health nonce before reporting the public boundary ready, automatically reconnects a dead tunnel, and cancels pending recovery work on shutdown.
- Quick tunnels also reconnect automatically, but Cloudflare can assign a new URL. The helper refuses to re-enable custom API mode against a stale URL, shows **Codex URL Stale**, and can copy the replacement URL and open Cursor settings. Cursor exposes no supported extension API for changing this private setting automatically.
- Cloudflare documents quick tunnels as a development service with a 200 in-flight request limit. Use a named tunnel for sustained or concurrent Agent work.
- Cursor built-in model IDs may bypass the custom OpenAI base URL. Use the `ccl-` aliases.
- Cursor does not expose a reasoning-effort control for custom models. The proxy publishes `-low`, `-medium`, `-high`, `-xhigh`, and `-max` aliases when the selected Codex model supports them; `-max` is the highest published effort.
- The proxy must remain running during Agent use.
- Encrypted reasoning replay is held in private process memory for up to 24 idle hours and is bounded to 64 MiB globally. Sticky turn-routing state still expires after one hour. Exact conversation-prefix anchors, model identity, cache identity, and complete tool call/output pairs gate every insertion.
- Conversation identity prefers Cursor/Codex thread metadata and explicit prompt-cache keys. Without one, the proxy uses isolated in-memory UUIDs and follows unique history/tool anchors. Indistinguishable first requests cannot be associated safely and intentionally receive separate identities.
- Models whose Codex metadata advertises search receive OpenAI's live native server-side `web_search` tool automatically. Existing declarations are preserved without duplication, explicit `tool_choice: "none"` is honored, and search calls plus URL citations round-trip through Chat history. For Responses Lite models, client tools stay in `additional_tools`; hosted search is sent top-level without the Lite-only transport marker that rejects hosted tools.
- When a client omits `reasoning.summary`, the proxy requests `concise`; explicit supported summary settings remain unchanged.
- Turn state is replayed only when the upstream returns `x-codex-turn-state`, and only within the same user turn. Some accounts or backend revisions do not emit it.
- Modern implicit prompt-cache options remain intact through normalization. A WebSocket attempt omits only implicit options while retaining `prompt_cache_key`; its original body remains intact for HTTP fallback. Dedicated HTTP traffic retries rejected implicit mode with the key intact and remembers that capability per model. Unsupported legacy implicit options are dropped with the key intact. Explicit controls, breakpoints, and 24-hour retention are never silently removed.
- Upstream WebSocket sessions are pooled by account/model/conversation and use `previous_response_id` only after an exact context match. Idle sessions rotate before the upstream 60-minute limit. An incomplete response opens a fresh WebSocket on the next request; busy, failed, limited, or incompatible sessions fall back to HTTP. Transient failures are retried only before client-visible output.
- The proxy forwards a bounded host-provided `x-oai-attestation` but does not invent one. ChatGPT may change this undocumented contract.
- Non-macOS credential stores and generic providers are intentionally omitted.

## Security

- Inference and model discovery require a persistent random 256-bit bearer key.
- The HTTP server binds only to `127.0.0.1`.
- Cloudflared starts with `--config /dev/null` so existing ingress configuration cannot expose extra services.
- No CORS headers are emitted.
- OAuth credentials remain in the official Codex auth file. Every read rejects symlinks and foreign/non-regular files and repairs the file mode to `0600`. Proxy refreshes are coalesced in-process, cooperatively locked across proxy processes, rechecked before atomic private writes, and recover if another process rotates the token. The official Codex CLI does not honor this proxy-specific lock, so simultaneous refreshes by an independently running CLI cannot be made atomic by this project.
- Unknown routes return 404; there is no route that reveals configuration or secrets.

See [`docs/behavior-ledger.md`](docs/behavior-ledger.md) for sourced compatibility decisions.
