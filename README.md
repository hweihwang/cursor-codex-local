# cursor-codex-local

Route Cursor Agent requests by exact model alias to one of three fixed provider types:

- `codex_subscription`: ChatGPT Codex OAuth, Responses WebSocket, and HTTP fallback.
- `openai_responses`: bearer-authenticated OpenAI-compatible `/responses` over HTTP.
- `openai_chat_completions`: bearer-authenticated OpenAI-compatible `/chat/completions`, with an optional Kimi preserved-thinking profile.

```text
Cursor Agent → authenticated local/tunnel inference endpoint → exact alias registry
                                                         ├─ Codex subscription
                                                         ├─ Responses API
                                                         └─ Chat Completions API
```

Choosing a custom model in Cursor chooses its provider. There is no mutable active provider, availability-based selection, cross-provider failover, or arbitrary model passthrough.

A bundled Cursor helper keeps custom OpenAI API mode aligned with provider readiness when Cursor activates third-party UI extensions. Cursor 3.14.7's standalone Agents window listed the installed helper but did not emit a helper heartbeat, so helper-absent operation is a required supported path rather than an emergency assumption. Without a live desktop helper, the daemon narrowly reconciles the same persisted boolean when Cursor's configured endpoint already matches. A transition to zero ready providers disables custom API mode. Codex auth and model-cache readiness is revalidated while the daemon runs; recovery republishes the local endpoint or starts the deferred tunnel. When no bridge request is active, daemon startup, tunnel recovery, and provider recovery automatically synchronize Cursor's saved endpoint, enable every public alias, select the configured default in global and empty-Agent-draft state, and enable custom API mode, safely restarting a running Cursor around the private-state update.

This is an independent, unofficial project. It is not affiliated with, endorsed by, or sponsored by Cursor, OpenAI, Cloudflare, Cline, or Moonshot. Undocumented provider and Cursor interfaces can change without notice. Use each service only as permitted by its terms and your account authorization.

## Scope

- macOS 13 or newer; Apple silicon is tested and Intel source builds are best-effort.
- Bun 1.3.14 exactly.
- Strict private provider configuration at `~/.cursor-codex-local/config.json`.
- One or more named provider instances and user-controlled public model aliases.
- One to eight credentials per API-key provider, pooled only inside that provider.
- `GET /health`, authenticated `GET /v1/models`, and authenticated `POST /v1/chat/completions` on the inference listener.
- Optional Cloudflare quick or named tunnel.
- A transient, separately bound loopback management app started explicitly with `cursor-codex-local app`.

The project does not provide a generic provider SDK, tunnel-exposed management API, persistent dashboard, prompt analytics, or fake OpenAI compaction.

Public releases are source-only. GitHub releases do not attach locally compiled CLI or VSIX artifacts.

## Build and verification

Requirements:

- Bun 1.3.14 exactly.
- Xcode command-line tools.
- Cursor in `/Applications/Cursor.app` for helper installation.
- `cloudflared` only when tunneling is enabled.
- `codex login` and a current `models_cache.json` only for Codex subscription providers.

```bash
bun install --frozen-lockfile
bun run check
```

`bun run check` runs portable tests, deterministic provider E2E tests with local fake upstreams, typechecking, the compiled CLI build, ad-hoc local signing, and VSIX packaging. It does not invoke external providers, Keychain integration, launchd integration, Cursor UI, or a browser.

Additional gates:

```bash
bun run test:macos-e2e  # disposable Keychain, LaunchAgents, compiled CLI, and VSIX checks
bun run test:live       # opt-in real Codex, configured API providers, and tunnel checks; may consume quota
```

The live provider gate reports an explicit skip for a provider type that has no configured ready instance. Run `test:live:codex`, `test:live:providers`, or `test:live:tunnel` separately when only one external layer is available.

The macOS gate uses unique temporary resources and never uses the production launch label, installed config, normal provider credentials, or Cursor mode. Built artifacts are:

```text
dist/cursor-codex-local
dist/cursor-codex-local-helper.vsix
```

Keep `dist/build.json`, `LICENSE`, and `THIRD_PARTY_NOTICES.md` beside them. The artifacts are local builds, not publisher-signed or notarized binaries.

## Configuration and migration

On first setup or daemon start, v0.2.0 creates `config.json` atomically with mode `0600` in a `0700` directory. Once the file exists, legacy sources are never silently re-imported.

Automatic first migration creates:

- `Codex Subscription` with `ccl-gpt-5.6-sol-max` when the default Codex auth/cache files exist. Native OpenAI search migrates **off**.
- One `ClinePass` Chat Completions provider containing every discovered `CLINEPASS_API_KEY[_2..8]` reference, plus `ccl-kimi-k3` with `kimi_preserved_thinking`.

Legacy ClinePass keys remain externally owned: migration does not copy, change, or delete them. The removed `--model`, `--effort`, and `--no-web-search` launch flags are accepted with warnings for v0.2.0 and omitted from newly generated plists.

The config uses a strict fixed union. Unknown fields, duplicate case-insensitive provider names, duplicate aliases, malformed URLs/IDs, and invalid defaults are rejected. API keys and OAuth tokens never appear in this file.

## Setup

Build and prepare the local installation:

```bash
bun run build
./dist/cursor-codex-local setup
```

If migration found a ready legacy provider, activate immediately:

```bash
bun run activate
```

Otherwise add a provider first. Interactive `provider add` prompts for omitted values and hides secrets:

```bash
cursor-codex-local provider add
```

Explicit Codex example:

```bash
cursor-codex-local provider add \
  --type codex_subscription \
  --name "Personal Codex" \
  --codex-home "$HOME/.codex" \
  --alias personal-codex \
  --upstream-model gpt-5.6-sol \
  --reasoning-effort max
```

Explicit Responses example, with the secret supplied through stdin rather than process arguments:

```bash
printf '%s\n' "$OPENAI_API_KEY" | cursor-codex-local provider add \
  --type openai_responses \
  --name "OpenAI Work" \
  --base-url https://api.openai.com/v1 \
  --credential-label Primary \
  --alias work-gpt \
  --upstream-model gpt-example
```

After at least one provider is ready, run `bun run activate`. Activation is transactional and succeeds only when authenticated `/v1/models` publishes a configured ready alias. It preserves artifact digests, build identity, helper identity, previous installation/plist rollback, and supported network/process options.

Activation automatically synchronizes Cursor when no bridge request is active. Run `cursor-codex-local app` to see the dedicated **Cursor control** status and manual repair/built-ins controls. Then:

1. Run `cursor-codex-local key copy` and paste the clipboard value as the OpenAI API key if this is the first setup or the proxy key changed.
2. Select the alias in Agent when you want a model other than the configured default.

The equivalent manual fallback is to set **OpenAI Base URL** to the printed URL ending in `/v1`, add aliases printed by `cursor-codex-local models` as custom models, and select the default alias.

The proxy bearer is stored in macOS Keychain under `CURSOR_CODEX_LOCAL_PROXY_KEY`. Project-owned provider credentials use the fixed service `CURSOR_CODEX_LOCAL_PROVIDER_CREDENTIAL` and accounts derived from provider and credential UUIDs.

## Commands

```text
cursor-codex-local setup [--no-tunnel]

cursor-codex-local provider add [flags]
cursor-codex-local provider list [--json]
cursor-codex-local provider edit <provider> [flags]
cursor-codex-local provider remove <provider> [--replacement-default <alias>]
cursor-codex-local provider test <provider> [--json]

cursor-codex-local credential set <provider> [<credential-id>] [--label <label>]
cursor-codex-local credential remove <provider> <credential-id>
cursor-codex-local model add <provider> [flags]
cursor-codex-local model edit <alias> [capability flags]
cursor-codex-local model remove <alias> [--replacement-default <alias>]
cursor-codex-local default set <alias>

cursor-codex-local models [--json]
cursor-codex-local status [--json]
cursor-codex-local app
cursor-codex-local key copy|rotate|revoke
cursor-codex-local mode local|builtins
cursor-codex-local uninstall [--keep-config] [--yes]
cursor-codex-local version [--json]

cursor-codex-local [--port N] [--no-tunnel]
  [--tunnel-id UUID --tunnel-url https://example.com] [--verbose]
```

A provider reference is its UUID or exact unique name. `provider test` validates Codex auth/cache or performs authenticated `/models` discovery for API providers; it does not issue a paid generation. Endpoints without model discovery are reported as limited.
`status` reports daemon/provider state together with safe Cursor synchronization state and an `endToEndReady` verdict; it does not report ready while Cursor is disabled, stale, or pointed at another tunnel.

Model mappings may include evidence-backed context metadata with `--context-window`, optional `--max-output`, `--capability-source provider_documented|live_probe|operator_override`, and `--verified-at YYYY-MM-DD`. `--cursor-max-mode` is accepted only when the declared context window exceeds 200,000 tokens. For example:

```bash
cursor-codex-local model edit ccl-kimi-k3 \
  --context-window 1000000 \
  --capability-source live_probe \
  --verified-at 2026-08-03 \
  --cursor-max-mode
```

The bridge publishes declared limits in authenticated model discovery, uses them for context diagnostics, and gives declared long-context Chat requests a bounded five-minute response-header admission window. When that alias is the default, Cursor synchronization also saves its private Max Mode setting. This is capability metadata and client configuration, not a promise that Cursor or an upstream provider will accept every payload up to the declared limit. Live probes accepted 900,093 Kimi input tokens through the bridge and 1,000,090 DeepSeek V4 Flash input tokens directly through the configured OpenCode Go endpoint. Cursor 3.14.7 still displayed and enforced a 200K custom-model context window with Max Mode saved. The bridge cannot override that client-managed limit; reverify after Cursor upgrades.

Every mutation validates the whole candidate, writes atomically, and restarts the managed daemon once. Codex provider/model mutations validate the selected home, auth, cached model, and fixed effort before commit. Project credential replacement/removal and config writes are transactional: on a config or Keychain failure, the prior secret and its config reference are restored. Apply changes between tasks. During shutdown, tunnel supervision is quiesced first while the current data tunnel and provider transports remain alive for up to 10 seconds of request drain; the Cursor endpoint is disabled before new work is refused. A restart clears encrypted-reasoning replay, Codex turn/transport continuation, credential affinity, and cooldown state. A request still active at the deadline may be terminated.

Default `uninstall` asks for explicit confirmation before removing project config and project-owned provider credentials; use `--yes` only for an intentional noninteractive uninstall. It never removes Codex homes or legacy ClinePass keys. `uninstall --keep-config` also preserves installation identity and project-owned provider credentials.

## Transient localhost app

```bash
cursor-codex-local app
```

The command starts a separate foreground listener on an ephemeral `127.0.0.1` port and opens the default browser. It remains available while the inference daemon restarts and exits on Ctrl-C. The app exposes provider, credential, model capability/Max Mode-flag, default, Cursor-configuration, mode, and proxy-key controls through the same typed operations as the CLI. A top-level **Cursor control** section refreshes safe status while visible and shows automatic-recovery state, active and saved endpoints, custom API mode, every configured/missing alias, default selection, the synchronized Max Mode flag, manual repair, built-ins, and refresh actions. Cursor currently retains a separate 200K custom-model context ceiling even when that flag is enabled. Overview and Activity refresh while visible and show bounded content-free endpoint, mode, readiness, error, quota, provider/model, context usage, ordinal run/branch/request amplification, terminal outcomes, request bytes, upstream attempts, transport, cache, reasoning, tool/search, provider-reported cost, usage, and latency insights from private runtime state. Missing provider cost is shown as unavailable, never as zero.

Automatic recovery and **Use local bridge / repair Cursor** both gracefully quit a running Cursor instance, wait for it to exit, refresh the runtime target, save the current HTTPS tunnel URL, add and enable every configured public alias, remove those aliases from Cursor's disabled-model list, select the configured default in global composer state and Cursor's persisted empty-Agent draft, refresh its model-usage timestamp, save its Max Mode flag, and enable custom API mode in Cursor's private application-state database before reopening Cursor. Automatic recovery waits until the bridge has no active request and runs only in local-provider mode after daemon startup, tunnel recovery, or provider recovery. A temporarily unavailable or changed runtime target remains pending and is retried instead of abandoning synchronization. Quitting first prevents Cursor's stale in-memory state from overwriting the database update. The operation preserves unrelated Cursor settings, model overrides, timestamps, and draft fields; requires a fresh ready runtime; rejects an untrusted database path; aborts before writing if Cursor cannot quit; and never returns application-state or draft rows to the browser. Existing non-empty tasks retain the model they were created with. Cursor does not document this database as a supported configuration API, so a future Cursor release may require this integration to be updated.

The plain loopback URL is reloadable while the foreground app process is running. The server validates exact Host and mutation Origin, rejects CORS/preflight and unknown methods/routes, bounds request bodies/structure, returns no credential values, and applies no-store/CSP/frame/referrer/nosniff protections with a fresh CSP nonce on every response. It uses no cookies or browser storage.

Management routes are never added to the inference listener or Cloudflare tunnel.

## Routing, protocol, and readiness

- Routing resolves an exact configured alias before protocol normalization. A missing model uses only `defaultModel`; an unknown alias reaches no upstream.
- A known alias whose provider is unready returns `provider_unavailable` and never reroutes.
- `/v1/models` publishes only public aliases on currently ready providers, including declared `context_window` and `max_output_tokens` metadata when configured. Fixed hidden legacy aliases remain accepted but unpublished.
- One trailing `-extra` requests priority only for a Codex model whose metadata supports it; an exact alias ending in `-extra` wins first.
- Responses providers force `store: false`, request encrypted reasoning, and replay it only at bounded exact provider/model/cache/history anchors with complete call/output pairs.
- Standard Responses sends only bearer/content-negotiation headers over HTTP. It does not send Codex account, originator, Lite, turn-state, or WebSocket metadata.
- Standard Chat conversion handles Cursor Chat/Responses bodies, custom grammar tools, namespaces, client tool search, multimodal tool outputs, typed terminal items, usage, and reverse mappings. Kimi effort/placeholders/preserved thinking apply only when that profile is selected.
- Credential pools use conversation-sticky ranking and anonymous round-robin. `401`/`403` removes one key for the process lifetime; `402`/`429` cools it down; retryable pre-output failures may use another key in the same provider. There is no midstream or cross-provider failover.
- One missing credential does not block usable siblings. Auth exhaustion makes only that provider unready; quota cooldowns and transient failures do not flap readiness.
- Codex providers re-read descriptor-validated auth and model metadata every readiness cycle. A durable `401`/`403` disables that provider until the access token changes; repaired auth/cache files recover without a daemon restart. A daemon that started with no ready provider creates and verifies its tunnel only when recovery requires publication.

Pool only accounts you control and are authorized to use together. Configure one credential when provider policy does not permit pooling.

## Search and compaction

Cursor owns web search and compacted history by default. The bridge preserves Cursor's `WebSearch` declaration and never injects `context_management`.

Only a Codex subscription provider can opt into experimental native OpenAI search. When enabled and supported by model metadata, the bridge suppresses only the competing Cursor search declaration, injects one hosted search tool, preserves citations, and retains the narrow Responses Lite compatibility retry. If native search is unavailable, Cursor search remains intact.

## Tunnels and operational limits

For a stable public URL, create a named Cloudflare tunnel and activate with its UUID and HTTPS origin:

```bash
cloudflared tunnel create cursor-codex-local
cloudflared tunnel route dns <UUID-or-name> codex.example.com
bun run activate -- --tunnel-id <UUID> --tunnel-url https://codex.example.com
```

Quick tunnels are suitable for development but can change URL. The daemon verifies the published health/auth boundary while the tunnel is running and replaces a quick tunnel whose hostname dies even if `cloudflared` remains alive. The helper refuses to re-enable custom mode against the stale endpoint; once no bridge request is active, the daemon safely restarts Cursor and applies the verified replacement URL automatically. The admin app shows both endpoints and retains a manual repair action. Named and quick tunnel processes are supervised, but the local proxy remains the trust boundary and requires its bearer token.

Cursor inline edit and tab autocomplete remain on Cursor's own backend; this bridge serves Agent/chat requests only. In-memory replay, turn routing, credential affinity, cooldown, and response telemetry reset on daemon restart. No state is hot-reloaded.

## Data handling

Depending on the selected alias, the bridge sends request content to:

| Recipient | Data sent |
|---|---|
| OpenAI ChatGPT Codex | Prompt/conversation/tool context, attachments, selected Codex model controls, Codex OAuth/account metadata required by that transport |
| OpenAI Responses-compatible provider | Prompt/conversation/tool context, attachments, selected upstream model, and that provider's bearer credential |
| OpenAI Chat-compatible provider, including ClinePass | Converted prompt/conversation/tool context, attachments, selected upstream model, and that provider's bearer credential |
| Cloudflare, when tunneling | Encrypted transit traffic and ordinary tunnel metadata |
| Cursor | The custom endpoint response and normal Cursor client state |

The bridge does not persist prompts, tool arguments, response text, attachments, conversation IDs, turn state, API keys, OAuth tokens, or encrypted reasoning. Encrypted reasoning, branch fingerprints, and continuity state remain in bounded private process memory. Private `runtime.json` stores only bounded content-free provider attribution, ordinal run/branch/request numbers, terminal outcome/status/code, configured context limits, request byte counts, credential positions, upstream outcomes/statuses, readiness, quota, transport/cache/tool counts, provider-reported usage/cost, and timing telemetry.

## Security

- Inference requires an exact Keychain-backed bearer token; `/health` is the only unauthenticated route.
- Provider base URLs require HTTPS, except loopback HTTP, and reject credentials, query, fragment, and redirects before credential forwarding.
- Secrets enter Keychain through `security -i` stdin and verified readback, never command arguments.
- Project-owned credential mutations delete or replace Keychain data transactionally with config commit and restore prior secrets/references on failure.
- Provider and conversation state are isolated. A shared upstream model string does not share replay or credentials across providers.
- Config/runtime/log/lock files use private ownership and atomic writes; Codex auth reads retain descriptor, owner, regular-file, and mode checks.
- Request bytes/shape, concurrency, SSE events/buffers, upstream bodies, timeouts, telemetry, and replay memory are bounded.
- Verbose logging is structural only and excludes content, IDs, and credentials.

Review [`docs/behavior-ledger.md`](docs/behavior-ledger.md) for the detailed compatibility and security decisions.
