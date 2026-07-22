# cursor-codex-local

Use a ChatGPT Codex subscription from Cursor's native Agent through a small authenticated OpenAI-compatible endpoint.

```text
Cursor Agent → authenticated Cloudflare quick tunnel → 127.0.0.1 Bun proxy → ChatGPT Codex Responses
```

A bundled Cursor helper repairs Cursor's OpenAI API Key toggle while the proxy is healthy. It has no webview, OAuth access, proxy-key access, or network server.

The Chat bridge preserves Codex encrypted reasoning across Cursor tool loops with a bounded, exact-prefix replay cache. It also carries reasoning summaries, typed response items, current turn-routing metadata, model-specific capabilities, and detailed cache/reasoning token usage. Current Codex models use the Responses Lite wire shape without flattening Cursor's tool history.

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

The live test covers encrypted-reasoning replay, a complete tool loop, a new user turn, official built-in tool schemas, custom grammar tools, multimodal tool output, detailed usage, and prompt-cache compatibility. It prints structural booleans and counts only.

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
3. Add one of the printed custom model IDs, such as `ccl-gpt-5.6-sol`.
4. Select that custom model in Agent.

The key remains in macOS Keychain under service `CURSOR_CODEX_LOCAL_PROXY_KEY`. The CLI never prints it.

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
cursor-codex-local [--port N] [--no-tunnel] [--model ID] [--effort LEVEL] [--verbose]
```

`--verbose` logs structural request information only, never prompts or credentials.

## Operational limits

- Quick-tunnel URLs change after the process restarts; update Cursor's base URL. Startup validates the public boundary and retries DNS-unpublished hostnames before reporting ready.
- Cursor built-in model IDs may bypass the custom OpenAI base URL. Use the `ccl-` aliases.
- The proxy must remain running during Agent use.
- Encrypted reasoning replay is held in private process memory for one hour and is bounded to 64 MiB globally. Exact conversation-prefix anchors, model identity, and cache identity prevent cross-conversation insertion. If Cursor provides no conversation identity, the proxy derives a stable fallback from the first user turn; identical first turns can therefore share a cache identity, but exact anchors still gate every insertion.
- Turn state is replayed only when the upstream returns `x-codex-turn-state`, and only within the same user turn. Some accounts or backend revisions do not emit it.
- Modern implicit prompt-cache options are attempted natively. The current ChatGPT Codex endpoint rejects those options, so the proxy retries implicit mode with `prompt_cache_key` intact and remembers that capability per model. Explicit cache controls are never silently removed.
- Stable named tunnels, non-macOS credential stores, WebSocket upstream transport, and generic providers are intentionally omitted.

## Security

- Inference and model discovery require a persistent random 256-bit bearer key.
- The HTTP server binds only to `127.0.0.1`.
- Cloudflared starts with `--config /dev/null` so existing ingress configuration cannot expose extra services.
- No CORS headers are emitted.
- OAuth credentials remain in the official Codex auth file and refresh writes are atomic and private.
- Unknown routes return 404; there is no route that reveals configuration or secrets.

See [`docs/behavior-ledger.md`](docs/behavior-ledger.md) for sourced compatibility decisions.
