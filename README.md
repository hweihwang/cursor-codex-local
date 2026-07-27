# cursor-codex-local

Use a ChatGPT Codex subscription from Cursor's native Agent through a small authenticated OpenAI-compatible endpoint. Optional ClinePass models (Kimi K3) use an explicit request/response compatibility converter; requests are not forwarded verbatim.

```text
Cursor Agent → authenticated Cloudflare tunnel → 127.0.0.1 Bun proxy → ChatGPT Codex Responses (WebSocket, HTTP fallback)
                                                                   ↘ ClinePass Chat Completions (Kimi K3)
```

A bundled Cursor helper repairs Cursor's OpenAI API Key toggle while the proxy is healthy. When no desktop extension host is alive (including standalone Cursor Agents), the proxy narrowly maintains the same persisted boolean itself if the configured base URL already matches. Neither component rewrites the base URL or API key.

The Chat bridge preserves Codex encrypted reasoning across Cursor tool loops with a bounded, exact-prefix replay cache. Tool-call replay is atomic, so stopping before a tool result cannot resurrect an orphan call. It also carries concise reasoning summaries, native OpenAI web search with URL citations, typed response items, current turn-routing metadata, model-specific capabilities, quota visibility, and detailed cache/reasoning token usage. Current Codex models keep the Responses Lite input shape without flattening Cursor's tool history.

## Scope

- macOS only.
- One local Codex account from `~/.codex/auth.json` created by `codex login`.
- Optional ClinePass models (currently `ccl-kimi-k3` → `cline-pass/kimi-k3`) when a `CLINEPASS_API_KEY` generic-password entry exists in macOS Keychain.
- Routes: `GET /health`, authenticated `GET /v1/models`, authenticated `POST /v1/chat/completions`.
- No dashboard, management API, analytics, plaintext token database, or unauthenticated inference mode.

This is an independent, unofficial project. It is not affiliated with, endorsed by, or sponsored by Cursor, OpenAI, Cloudflare, Cline, or Moonshot. Those names and marks belong to their respective owners. The undocumented ChatGPT Codex and Cursor interfaces can change without notice. Use each service only as permitted by its terms and your account authorization.

Relevant provider terms include [OpenAI's terms](https://openai.com/policies/terms-of-use/), [Cloudflare's self-serve agreement](https://www.cloudflare.com/terms/), and [Cline's terms](https://cline.bot/tos). This project does not grant additional provider rights or determine whether a particular account configuration is permitted.

Public releases are source-only. GitHub releases never attach the locally compiled CLI or helper VSIX; users build both from the tagged source with the pinned toolchain.

## Compatibility

Development baseline recorded 2026-07-27:

| Component | Supported/tested baseline |
|---|---|
| macOS | 13 or newer; Apple silicon tested on macOS 27.0 |
| Architecture | Apple silicon supported; Intel source builds are best-effort until covered by CI |
| Cursor | 3.13.10; private settings and commands are best-effort |
| Codex CLI | 0.146.0-alpha.10.1; must populate a cache containing `gpt-5.6-sol` with `max` effort |
| cloudflared | 2026.7.3 when tunneling is enabled |
| Bun | exactly 1.3.14 |

The extension API floor is VS Code 1.90, but that does not imply compatibility with ordinary VS Code. Only Cursor's macOS desktop host is supported.

## Build

Requirements:

- Bun 1.3.14 exactly
- `cloudflared` (`brew install cloudflared`), unless activating with `--no-tunnel`
- Cursor in `/Applications/Cursor.app`
- a successful `codex login`
- a refreshed `~/.codex/models_cache.json` containing `gpt-5.6-sol` with `max` effort (open/update Codex once before setup)

```bash
bun install --frozen-lockfile
bun run check
```

`bun run check` runs the local regression suite, typecheck, build, ad-hoc local code signing, and VSIX packaging. The ad-hoc signature is for a local build only; it is not a publisher signature or notarization. To exercise the real ChatGPT Codex endpoint after `codex login`, run the opt-in network test:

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

`dist/` also contains `build.json`, `LICENSE`, and `THIRD_PARTY_NOTICES.md`. Keep the local artifacts together so integrity verification and setup can find them. Do not redistribute these Bun-compiled artifacts; public releases contain tagged source only.

Maintainers validate a source release with `bun run release:check`. It requires the canonical GitHub origin, an exact pinned Bun version, a clean worktree, and no tracked build artifacts. Pushing a matching `v<package-version>` tag runs the release workflow and creates a GitHub release with source archives only.

## Setup and use

Use the activation command for a local installation:

```bash
bun run activate
./dist/cursor-codex-local key copy
```

`activate` serializes the full lifecycle, builds into a staging directory, verifies artifact SHA-256 values and the embedded helper build ID, prepares the proxy key and installation ID before launchd starts, force-installs the VSIX, atomically installs under `~/.cursor-codex-local/current`, and creates `~/.local/bin/cursor-codex-local` when that path is free. It installs a persistent per-user launch agent and succeeds only after authenticated model discovery and build identities match. Failed upgrades restore the previous artifacts, helper, plist, launch arguments, and service. Failed first installs remove the incomplete service, helper, symlink, and artifacts.

Ensure `~/.local/bin` is in `PATH`, or invoke `~/.cursor-codex-local/current/cursor-codex-local` directly.

Run options passed after `activate` replace the launch-agent options. An optionless upgrade preserves the installed options:

```bash
bun run activate -- --tunnel-id <UUID> --tunnel-url https://codex.example.com
```

In Cursor settings:

1. Set **OpenAI Base URL** to the printed URL ending in `/v1`.
2. Paste the copied value as the OpenAI API key.
3. Add the printed custom model IDs: `ccl-gpt-5.6-sol-max`, plus `ccl-kimi-k3` when ClinePass is configured.
4. Select a custom model in Agent.

The key remains in macOS Keychain under service `CURSOR_CODEX_LOCAL_PROXY_KEY`. First-run creation is sent through `security -i` input and verified by readback; the CLI never prints the key or places it in process arguments.

## ClinePass models

Kimi K3 is served as `ccl-kimi-k3` when a `CLINEPASS_API_KEY` generic-password entry exists in the login Keychain, for example:

```bash
security add-generic-password -s CLINEPASS_API_KEY -a "$USER" -w
```

Create the API key in [app.cline.bot](https://app.cline.bot) under **Settings > API Keys**. The proxy converts Cursor's Agent requests to Cline's OpenAI-compatible Chat Completions API (see Operational limits for the exact mapping) and maps responses back, including `reasoning_content` for Kimi K3's always-on thinking, raw ApplyPatch payloads, terminal `response_items`, and usage. Without the Keychain entry the proxy starts without the model and `cursor-codex-local models` omits it.

### Key pooling

Multiple ClinePass accounts can be pooled. Add extra keys as numbered Keychain entries (up to 8):

```bash
security add-generic-password -s CLINEPASS_API_KEY_2 -a "$USER" -w
security add-generic-password -s CLINEPASS_API_KEY_3 -a "$USER" -w
```

Requests stick to one key per conversation (hashed from Cursor's thread/session identity) so Moonshot's per-account prefix cache keeps working within a conversation; anonymous requests round-robin. A key that returns 402/429 cools down (using the upstream `Retry-After`, otherwise 15 minutes) and a key that returns 401/403 is removed from the pool for the process lifetime; the request fails over to the next key before any client-visible output. If every key is unavailable the proxy fails fast with 429 and a bounded client-facing `Retry-After` while retaining the full internal cooldown. Cooldowns and dead keys are in-memory and reset when the proxy restarts. Failover events are logged without key material.

Pooling is not permission to bypass provider rules. Configure only accounts you control and are authorized to use together, and only when the provider permits that usage. If your provider policy does not permit pooling, configure only `CLINEPASS_API_KEY`.

Switch between routing modes:

```bash
cursor-codex-local mode local
cursor-codex-local mode builtins
```

The status-bar item offers the same switch. A live desktop helper owns in-process toggle repair. Without one, the healthy proxy updates only Cursor's persisted `useOpenAIKey` field, and only when the existing base URL matches the ready endpoint.

## Commands

```text
cursor-codex-local setup
cursor-codex-local setup --no-tunnel
cursor-codex-local uninstall
cursor-codex-local version [--json]
cursor-codex-local models
cursor-codex-local key copy
cursor-codex-local key rotate
cursor-codex-local key revoke
cursor-codex-local mode local|builtins
cursor-codex-local [--port N] [--no-tunnel]
  [--tunnel-id UUID --tunnel-url https://codex.example.com]
  [--model ID] [--effort LEVEL] [--no-web-search] [--verbose]
```

`--verbose` logs structural request information only, never prompts or credentials.
`--no-web-search` is an emergency kill switch for native-search injection. Cursor's client-side `WebSearch` declaration is always removed.

`key rotate` replaces the public bearer and restarts the managed proxy. `key revoke` removes it and stops the managed proxy. Clipboard copies are cleared after 30 seconds only if the clipboard still contains the same key. `uninstall` restores Cursor built-in mode, removes the launch agent, helper, project-owned proxy key, symlink, and `~/.cursor-codex-local`; it never deletes ClinePass keys.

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
- Cursor built-in model IDs may bypass the custom OpenAI base URL. Use the printed `ccl-` IDs.
- The proxy publishes only `ccl-gpt-5.6-sol-max` and, with a ClinePass key, `ccl-kimi-k3`. Cursor background requests that send the hidden base ID are canonicalized to the Codex model and forced to `reasoning.effort=max`; every other model ID is rejected.
- ClinePass requests are down-converted, not proxied verbatim: Cursor's Responses-shaped bodies (or plain Chat bodies) become a strict OpenAI Chat Completions request. `custom` grammar tools such as ApplyPatch are emulated as functions with a single raw `input` string and unwrapped again on the way back; `namespace` tools flatten to qualified function names; client `tool_search` and Cursor's own client `WebSearch` remain available; hosted-only `web_search`/server `tool_search` declarations are dropped; `reasoning.effort` maps to Kimi's `low`/`high`/`max`; Codex-only fields (`store`, `prompt_cache_*`, `include`, `client_metadata`, summary/context reasoning, verbosity) are stripped. Reasoning deltas normalize to `reasoning_content`, and terminal chunks synthesize typed `response_items` so Cursor's harness round-trips history exactly as with Codex. Kimi K3's required Preserved Thinking is honored by carrying `reasoning_content` on assistant history messages in both directions.
- Moonshot's automatic prefix caching applies without parameters; conversion is deterministic and keeps stable prefixes, and `cached_tokens` flows back in usage. ClinePass usage limits are measured per account in the Cline dashboard. Mid-stream failures do not fail over between pooled keys (partial output may already be visible); pre-output failures do.
- Cursor's inline edit (Cmd+K) and tab autocomplete always stay on Cursor's own backend and cannot use this endpoint; the Agent/chat panel can.
- The ClinePass base URL defaults to `https://api.cline.bot/api/v1`. A non-default `CLINEPASS_BASE_URL` requires `CLINEPASS_ALLOW_UNSAFE_BASE_URL=1`, must be HTTPS, and cannot contain credentials, query, or fragment. Redirects are rejected so the API key cannot cross origins.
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

## Data handling

| Recipient | Data sent |
|---|---|
| OpenAI/ChatGPT Codex | Codex-routed prompts, conversation/tool context, attachments, generated tool schemas, and OAuth access token |
| Cline/ClinePass and its model provider | ClinePass-routed prompts, converted conversation/tool context, attachments, and the selected ClinePass API key |
| Cloudflare | Encrypted tunnel traffic and connection metadata when tunneling is enabled; `--no-tunnel` keeps the endpoint on loopback |
| Cursor | The configured base URL/API key and normal Agent traffic; the helper reads only local health/runtime state and Cursor's API-mode setting |

The project has no analytics service. Content-free local telemetry is limited to the fields documented under Operational limits. Prompt and response content is processed in memory and is not intentionally persisted by this project. Providers and Cursor may retain data under their own policies.

## Security

- Inference and model discovery require a persistent random 256-bit bearer key.
- The ClinePass API key is read only from the existing `CLINEPASS_API_KEY` macOS Keychain entry (the same entry other local tooling can create); the proxy never creates, prints, or persists it.
- The HTTP server binds only to `127.0.0.1`.
- Cloudflared starts with `--config /dev/null` so existing ingress configuration cannot expose extra services.
- No CORS headers are emitted.
- OAuth credentials remain in the official Codex auth file. Every read rejects symlinks and foreign/non-regular files and repairs the file mode to `0600`. Proxy refreshes are coalesced in-process, cooperatively locked across proxy processes, rechecked before atomic private writes, and recover if another process rotates the token. The official Codex CLI does not honor this proxy-specific lock, so simultaneous refreshes by an independently running CLI cannot be made atomic by this project.
- Unknown routes return 404; there is no route that reveals configuration or secrets.
- Authenticated requests are bounded by body size, structure depth/counts, global and per-conversation concurrency, SSE event/buffer size, WebSocket frame/response size, and upstream header/idle deadlines.
- See [`SECURITY.md`](SECURITY.md) for private vulnerability reporting. Never post credentials, tunnel URLs, auth files, Cursor databases, prompt content, or unredacted logs in public issues.

See [`docs/behavior-ledger.md`](docs/behavior-ledger.md) for sourced compatibility decisions.
