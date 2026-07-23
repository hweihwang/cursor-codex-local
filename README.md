# cursor-codex-local

Use a ChatGPT Codex subscription from Cursor's native Agent through a small authenticated OpenAI-compatible endpoint.

```text
Cursor Agent → authenticated Cloudflare tunnel → 127.0.0.1 Bun proxy → ChatGPT Codex Responses (WebSocket, HTTP fallback)
```

A bundled Cursor helper repairs Cursor's OpenAI API Key toggle while the proxy is healthy. When no desktop extension host is alive (including standalone Cursor Agents), the proxy narrowly maintains the same persisted boolean itself if the configured base URL already matches. Neither component rewrites the base URL or API key.

The Chat bridge preserves Codex encrypted reasoning across Cursor tool loops with a bounded, exact-prefix replay cache. Tool-call replay is atomic, so stopping before a tool result cannot resurrect an orphan call. It also carries concise reasoning summaries, native OpenAI web search with URL citations, typed response items, current turn-routing metadata, model-specific capabilities, quota visibility, and detailed cache/reasoning token usage. Current Codex models keep the Responses Lite input shape without flattening Cursor's tool history.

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

The live test covers real Cursor-shaped implicit-cache requests over WebSocket, exact incremental continuation, modern and legacy cache handling, a dedicated HTTP/cache-fallback probe, encrypted-reasoning replay, a complete tool loop, a new user turn, injected native web search and citations, native quota events, official built-in tool schemas, custom grammar tools, multimodal tool output, and detailed usage. It prints structural booleans and counts only.

Artifacts:

```text
dist/cursor-codex-local
dist/cursor-codex-local-helper.vsix
```

Keep both artifacts in the same directory so `setup` can find the helper.

## Setup and use

Use the activation command for a local installation:

```bash
bun run activate
./dist/cursor-codex-local key copy
```

`activate` builds the current source in a staging directory, embeds one content-derived build ID into the proxy and helper, force-installs the VSIX, atomically installs the artifacts under `~/.cursor-codex-local/current`, installs a persistent per-user launch agent, restarts the proxy, and returns success only after the installed helper and live proxy identities match the new build. If an open Cursor helper was present before installation, its upgraded heartbeat is required before success; otherwise the verified installed helper loads on the next desktop Cursor start. Failed upgrades restore the previous artifacts, helper, plist, launch arguments, and service. Failed first installs remove the incomplete service and artifacts. A live helper restarts Cursor's extension host when its installed build changes. A supervised proxy also exits when a newer completed build replaces it.

Run options passed after `activate` replace the launch-agent options. An optionless upgrade preserves the installed options:

```bash
bun run activate -- --tunnel-id <UUID> --tunnel-url https://codex.example.com
```

In Cursor settings:

1. Set **OpenAI Base URL** to the printed URL ending in `/v1`.
2. Paste the copied value as the OpenAI API key.
3. Add the only printed custom model ID: `ccl-gpt-5.6-sol-max`.
4. Select that custom model in Agent.

The key remains in macOS Keychain under service `CURSOR_CODEX_LOCAL_PROXY_KEY`. First-run creation is sent through `security -i` input and verified by readback; the CLI never prints the key or places it in process arguments.

Switch between routing modes:

```bash
cursor-codex-local mode local
cursor-codex-local mode builtins
```

The status-bar item offers the same switch. A live desktop helper owns in-process toggle repair. Without one, the healthy proxy updates only Cursor's persisted `useOpenAIKey` field, and only when the existing base URL matches the ready endpoint.

## Commands

```text
cursor-codex-local setup
cursor-codex-local version [--json]
cursor-codex-local models
cursor-codex-local key copy
cursor-codex-local mode local|builtins
cursor-codex-local [--port N] [--no-tunnel]
  [--tunnel-id UUID --tunnel-url https://codex.example.com]
  [--model ID] [--effort LEVEL] [--no-web-search] [--verbose]
```

`--verbose` logs structural request information only, never prompts or credentials.
`--no-web-search` is an emergency kill switch for native-search injection. Cursor's client-side `WebSearch` declaration is always removed.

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
- Standalone Cursor Agents does not host ordinary UI extensions. The launchd proxy therefore reconciles the persisted API-mode boolean every five seconds when no live helper exists. It uses SQLite `json_set` on that one field, preserves every sibling value, rejects a symlinked/foreign Cursor database, disables the field while the endpoint is unavailable or mismatched, and yields immediately when a desktop helper appears.
- Cloudflare documents quick tunnels as a development service with a 200 in-flight request limit. Use a named tunnel for sustained or concurrent Agent work.
- Cursor built-in model IDs may bypass the custom OpenAI base URL. Use `ccl-gpt-5.6-sol-max`.
- The proxy publishes only `ccl-gpt-5.6-sol-max`. Cursor background requests that send the hidden base ID are canonicalized to that model and forced to `reasoning.effort=max`; every other model ID is rejected.
- The proxy must remain running during Agent use.
- Encrypted reasoning replay is held in private process memory for up to 24 idle hours and is bounded to 64 MiB globally. Sticky turn-routing state still expires after one hour. Exact conversation-prefix anchors, model identity, cache identity, and complete tool call/output pairs gate every insertion.
- Conversation identity prefers Cursor/Codex thread metadata and explicit prompt-cache keys. Without one, the proxy uses isolated in-memory UUIDs and follows unique history/tool anchors. Indistinguishable first requests cannot be associated safely and intentionally receive separate identities.
- OpenAI's live native server-side `web_search` tool is injected automatically unless `--no-web-search` is set. Cursor's function/custom `WebSearch` declaration is removed so search has one owner; official native declarations are preserved without duplication, explicit `tool_choice: "none"` is honored, and search calls plus URL citations round-trip through Chat history. For Responses Lite, Cursor client tools stay in `additional_tools`; hosted search is sent top-level without the Lite-only transport marker. If that undocumented hybrid is rejected with its known incompatibility signature, only that request retries once without injected search and records the fallback.
- Fresh primary quota usage from native `codex.rate_limits` WebSocket events or compatible `x-codex-primary-*` HTTP headers is written to private `runtime.json` and shown in the helper tooltip. A fresh snapshot is also appended to 429 errors; stale or malformed data is ignored.
- Each completed response records content-free telemetry in the coalesced private runtime heartbeat: effective model/effort, transport and HTTP-fallback reason, WebSocket continuation or exact-prefix miss class, first-output/total latency, cache-read/write and reasoning usage, client/native-search tool counts, suppressed Cursor search declarations, citations, encrypted-reasoning output, and replay count. The latest 512 response records and session totals reset with the proxy. Prompts, tool arguments, response text, credentials, conversation IDs, and turn state are never persisted.
- Cursor terminal calls buffer their arguments until complete. Invalid optional `notify_on_output` values (empty or unsupported RE2 syntax) are removed before Cursor validates the call; commands and valid notification patterns are unchanged.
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
