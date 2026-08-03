# Provider Pivot v0.2.0: Locked Single-Run Implementation Plan

Status: **implemented and audited end to end; clean source-release/tag and a live OpenAI Responses credential remain**
Prepared: 2026-08-01
Audited: 2026-08-02
Target: one branch, one implementation run, one PR, one `v0.2.0` release

## 1. Authority and execution contract

This document is the authoritative implementation plan for replacing the current hard-wired Codex/ClinePass routing with a fixed three-type provider registry, complete CLI controls, a transient localhost app, migration, lifecycle handling, and end-to-end verification.

The next session should begin by reading this file, checking the worktree, and inspecting the referenced code before editing. Do not silently change these decisions because a different approach appears faster. Deviate only when a failing acceptance check or a newly discovered repository invariant proves that a decision is incorrect; record such a deviation in this document and in `docs/behavior-ledger.md`.

“Single run” means:

- One branch and one PR.
- One public release, `v0.2.0`.
- Provider pivot, migration, CLI, localhost app, runtime/extension changes, lifecycle changes, documentation, and all deterministic E2E checks are blocking deliverables.
- The gates below are internal checkpoints, not separate releases.
- Do not defer the app or telemetry attribution to a later release.

“100% E2E” means every required behavior has deterministic local E2E coverage. Live third-party calls are a separate opt-in layer because they require credentials, may consume quota, and cannot be reproducible release gates. Never claim a live check that was not run.

## 2. Observable definition of done

The release is complete only when all of the following are true:

1. Users can create multiple named provider instances of exactly these public types:
   - `codex_subscription`
   - `openai_responses`
   - `openai_chat_completions`
2. Every provider owns one or more model mappings with user-controlled public aliases.
3. Cursor chooses the provider by choosing a model alias on each request.
4. There is no mutable global “active provider.”
5. There is no cross-provider failover.
6. API-key-backed providers can own a pool of one to eight credentials.
7. Legacy Codex and ClinePass installations migrate automatically without splitting Cline keys into separate providers.
8. Unknown model IDs cannot pass through to an arbitrary upstream model.
9. Cursor owns web search and compaction by default.
10. Native OpenAI web search is an opt-in experimental feature only for `codex_subscription`.
11. No fake compaction flag and no `context_management` injection are shipped.
12. Every bridge/provider control is available from the terminal.
13. `cursor-codex-local app` provides equivalent bridge/provider controls and safe local insights through a separately bound transient loopback server.
14. Provider readiness is independent; one broken provider does not block ready siblings.
15. A transition to zero ready providers disables Cursor custom API mode in both helper-present and helper-absent operation.
16. Configuration mutations restart once with a bounded graceful drain and an honest continuity warning.
17. Both Responses provider types preserve encrypted reasoning across Cursor tool loops.
18. Existing protocol, security, tunnel, extension, activation, and release regressions continue passing unless explicitly superseded here.
19. All mandatory automated and manual-local gates in this document pass in the same implementation run.

## 3. Current-system facts that constrain the implementation

These are verified properties of the current repository and must guide placement of the changes:

- `src/server.ts` has a ClinePass early-return path rather than a provider abstraction.
- `src/protocol/request.ts` currently combines routing, model resolution, and Responses normalization. `resolveUpstreamModel()` strips `ccl-`/`ccl/` and otherwise passes arbitrary IDs through; this hole must be removed.
- `src/models.ts` publishes one max-only Codex alias and accepts four Codex-compatible forms through `resolvePublishedModelVariant()`.
- `src/clinepass.ts` already implements conversation-sticky credential pooling, cooldowns, dead-key handling, and pre-output failover.
- `src/clinepass-convert.ts` mixes general Chat conversion with Kimi-specific preserved-thinking behavior. The Kimi behavior must not leak into all Chat providers.
- `src/conversation-state.ts` provides bounded exact-prefix encrypted-reasoning replay. It currently also adds Codex metadata, which must be separated from generic replay preparation.
- `src/auth/codex-auth.ts` already accepts a path and derives its refresh-lock path from that auth path. Distinct Codex homes therefore receive distinct refresh locks without a new lock manager.
- `src/runtime.ts` and `extension/src/state.ts` both use runtime `schemaVersion: 1`.
- `extension/src/extension.ts` currently returns early on an unready runtime in both `checkAndFix()` and `reconcileCursorApiMode()`, preventing symmetric custom-mode disable.
- `src/main.ts` currently stops the tunnel before hard-stopping the server and closes the Codex upstream immediately. Graceful server drain requires reversing that dependency order.
- `src/commands.ts` has direct-process and launchd removal waits shorter than a meaningful drain.
- `scripts/activation.ts` has two independent launchd-removal waits and no plist `ExitTimeOut`.
- `docs/behavior-ledger.md` currently rejects tunnel-exposed management routes, a generic provider framework, `context_management`, and non-max global model routing. Those decisions must be amended narrowly rather than silently contradicted.

## 4. Target architecture

```mermaid
flowchart LR
    Cursor["Cursor Agent"] --> Tunnel["Cloudflare tunnel (optional)"]
    Cursor --> Inference["Authenticated inference listener"]
    Tunnel --> Inference

    Inference --> Boundary["Authentication, input bounds, admissions"]
    Boundary --> Registry["Provider registry and exact alias routing"]

    Registry --> Codex["Codex subscription provider"]
    Registry --> Responses["OpenAI Responses provider"]
    Registry --> Chat["OpenAI Chat Completions provider"]

    Codex --> ResponsesCodec["Shared Responses codec and replay"]
    Responses --> ResponsesCodec
    Chat --> ChatCodec["Shared Chat Completions codec"]

    Codex --> CodexTransport["Codex OAuth, WS pool, HTTP fallback"]
    Responses --> ResponsesHttp["Standard Responses HTTP transport"]
    Chat --> ChatHttp["Standard Chat HTTP transport"]

    CLI["CLI"] --> Controls["Shared control operations"]
    App["Transient localhost app"] --> Controls
    Controls --> Config["Private config.json"]
    Controls --> Keychain["macOS Keychain"]
    Controls --> Lifecycle["launchd restart and Cursor mode"]

    Registry --> Runtime["Backward-compatible runtime schema v1"]
    Runtime --> CLI
    Runtime --> App
```

Use a fixed discriminated union and a narrow registry. Do not build a generic plugin SDK, dynamic provider loader, factory hierarchy, or extension framework.

The smallest intended shape is:

- A strict persisted provider-config union.
- A registry that validates aliases and constructs concrete provider runtimes with a `switch` on the three supported types.
- One common Responses execution path parameterized by transport behavior.
- One common Chat Completions execution path with an optional Kimi compatibility profile.
- Provider-scoped conversation state and transport clients.

## 5. Persistent configuration

### 5.1 Location and ownership

Add `~/.cursor-codex-local/config.json`.

Requirements:

- File mode `0600`; containing directory `0700`.
- Use the existing private atomic-write behavior.
- Strictly validate the whole candidate before every write.
- Reject unknown fields to catch misspellings and stale configuration.
- Store no API keys, OAuth tokens, proxy bearer, cookies, refresh tokens, or browser capability tokens.
- Serialize every mutation with the existing lifecycle lock.
- UI and CLI use shared operation functions; neither performs an independent raw JSON overwrite.
- Do not add a generic `config edit` or whole-document `PUT` operation.

### 5.2 Schema

Conceptual example, with no real credentials:

```json
{
  "schemaVersion": 1,
  "defaultModel": "ccl-gpt-5.6-sol-max",
  "providers": [
    {
      "id": "provider-uuid",
      "name": "Personal Codex",
      "type": "codex_subscription",
      "codexHome": "/Users/example/.codex",
      "experimental": {
        "nativeWebSearch": false
      },
      "models": [
        {
          "alias": "ccl-gpt-5.6-sol-max",
          "upstreamModel": "gpt-5.6-sol",
          "reasoningEffort": "max"
        }
      ]
    },
    {
      "id": "provider-uuid",
      "name": "OpenAI Work",
      "type": "openai_responses",
      "baseUrl": "https://api.openai.com/v1",
      "credentials": [
        {
          "id": "credential-uuid",
          "label": "Primary",
          "source": "project_keychain"
        }
      ],
      "models": [
        {
          "alias": "work-gpt",
          "upstreamModel": "gpt-example"
        }
      ]
    },
    {
      "id": "provider-uuid",
      "name": "ClinePass",
      "type": "openai_chat_completions",
      "baseUrl": "https://api.cline.bot/api/v1",
      "credentials": [
        {
          "id": "credential-uuid",
          "label": "Legacy key 1",
          "source": "legacy_clinepass",
          "slot": 1
        }
      ],
      "models": [
        {
          "alias": "ccl-kimi-k3",
          "upstreamModel": "cline-pass/kimi-k3",
          "chatCompatibility": "kimi_preserved_thinking"
        }
      ]
    }
  ]
}
```

`defaultModel` may be `null` only when no configured model exists. Adding the first model sets it automatically. Removing the current default requires selecting a replacement in the same transaction unless it is the final configured model.

### 5.3 Validation rules

- Provider and credential IDs are generated UUIDs and immutable.
- Provider names are trimmed, control-character-free, bounded, and unique case-insensitively. Display names may otherwise contain normal Unicode and spaces.
- Commands accept a provider UUID or an exact unique provider name.
- Public model aliases are globally unique, lowercase, and match `^[a-z0-9][a-z0-9._/-]{0,127}$`.
- Upstream model IDs have a separate bounded allowlist suitable for OpenAI model identifiers; never infer one by stripping a public alias.
- Base URLs:
  - HTTPS by default.
  - HTTP only for loopback origins.
  - No username, password, query, or fragment.
  - Normalize trailing slashes.
  - Reject redirects before forwarding credentials.
- API-key providers support one to eight credential references.
- Project credential references always use the fixed project Keychain service; config cannot name an arbitrary Keychain service.
- Legacy Cline references use only the bounded `legacy_clinepass` slot enum.
- Codex config stores one absolute `codexHome`, from which `auth.json` and `models_cache.json` are derived.
- Changing a provider’s type is forbidden; remove and add instead.
- A structurally valid config may contain runtime-unready providers, but the composite add operation must not write a half-created provider.

## 6. Provider contracts

| Provider type | Codec | Transport/auth | Required special behavior |
|---|---|---|---|
| `codex_subscription` | Responses | Codex auth file, Responses WebSocket, HTTP fallback | Codex metadata, Responses Lite, replay, turn state, model metadata, quota, optional native search |
| `openai_responses` | Responses | Standard bearer-authenticated HTTP `/responses` | Standard headers only, encrypted-reasoning replay, no Codex WS/Lite/turn metadata |
| `openai_chat_completions` | Chat Completions | Standard bearer-authenticated HTTP `/chat/completions` | Responses/Chat conversion, custom-tool emulation, optional Kimi preserved-thinking profile |

### 6.1 Shared Responses behavior

Both Responses provider types must use the shared behavior required by `store: false` tool loops:

- Convert Cursor Chat-shaped or Responses-shaped input directly into a Responses body.
- Force `store: false`.
- Request `reasoning.encrypted_content` in `include`.
- Capture and sanitize encrypted reasoning returned by upstream.
- Replay it only at exact provider/model/cache/history anchors.
- Replay a call atomically only when every client tool call has its matching output.
- Preserve the existing one-pass prefix hashing and memory bounds.
- Strip invalid reasoning once, clear the corresponding replay state, and retry only before meaningful client output.
- Scope `ConversationStateStore` by provider runtime so equal upstream models/cache keys in different providers cannot collide.
- Keep the response mapper, typed items, terminal checks, usage mapping, retries, and stream cancellation behavior.

Refactor `ConversationStateStore` preparation so replay can be reused without injecting Codex metadata. Codex metadata and turn-state decoration are a separate Codex-only step.

### 6.2 Codex subscription

- `provider add` defaults to the current Codex home.
- Additional named providers may point to distinct Codex homes for distinct signed-in profiles.
- Construct auth with `new CodexAuth({ path: join(codexHome, "auth.json") })`.
- Do not build another refresh-lock manager: `CodexAuth` already derives a separate lock from each auth path.
- Load model metadata from `join(codexHome, "models_cache.json")`.
- Preserve existing descriptor-based auth-file security, refresh coalescing, refresh recovery, and atomic write behavior.
- Never delete a Codex home or its credentials.
- Validate configured Codex upstream models and fixed efforts against that provider’s model cache.
- Preserve Codex WebSocket continuation, HTTP/cache fallback, turn metadata, `x-codex-turn-state`, Responses Lite behavior, model capabilities, quota handling, and attestation forwarding.
- Fixed-effort aliases override request effort. Non-fixed aliases use explicit client effort or model metadata defaults.

### 6.3 Standard OpenAI Responses

- Default base URL is `https://api.openai.com/v1`.
- Send requests to `<baseUrl>/responses` over HTTP.
- Use only standard authorization/content negotiation headers.
- Do not send ChatGPT account headers, Codex originator headers, Responses Lite markers, Codex turn metadata, `x-codex-turn-state`, or the Codex WebSocket beta.
- Preserve shared encrypted-reasoning replay and response mapping.
- Generic model capabilities remain conservative: preserve valid explicit client controls and let the upstream validate unsupported model-specific options rather than fabricating Codex metadata.
- Preserve explicit official hosted tools supplied by the client, but do not inject native search automatically.

### 6.4 Standard Chat Completions and Kimi compatibility

Split current `src/clinepass-convert.ts` behavior into:

1. Standard Chat Completions conversion:
   - Responses-shaped and Chat-shaped input support.
   - System/developer instruction handling.
   - Custom grammar tools emulated as `{ input: string }` functions.
   - Namespace flattening and exact reverse mapping.
   - Client `tool_search`/`WebSearch` compatibility.
   - Hosted-only tool removal where Chat cannot represent it.
   - Multimodal input/tool output conversion.
   - Typed terminal `response_items` synthesis.
   - Terminal payload repair and usage mapping.
2. Optional `kimi_preserved_thinking` model profile:
   - Existing Kimi effort mapping.
   - Preserve `reasoning_content` through tool loops.
   - Add the required assistant tool-call reasoning placeholder only for this profile.

The migrated Cline model receives the Kimi profile. A normal OpenAI-compatible Chat provider must not receive Kimi placeholders or effort remapping.

### 6.5 Credential ownership and pooling

Use one fixed generic-password service for project-owned provider credentials:

`CURSOR_CODEX_LOCAL_PROVIDER_CREDENTIAL`

Derive the Keychain account from provider and credential UUIDs. Continue using stdin-driven `security -i` storage and verify by readback. Secrets must never enter process arguments, config, logs, runtime state, browser responses, screenshots, or documentation.

Pooling remains inside one named provider:

- Stable conversation-sticky ranking.
- Anonymous round-robin.
- `401`/`403`: mark that credential dead for the process lifetime.
- `402`/`429`: honor full upstream `Retry-After`, otherwise use the existing 15-minute cooldown.
- Retry another credential only before client-visible output.
- Retryable pre-output network/5xx failures may try another credential.
- Never fail over after visible output.
- Exhaustion returns a bounded client-facing `429` while retaining the full internal cooldown.
- Never continue into another provider.
- Keep cooldown/dead state in memory and document that restart clears it.

Pooling is permitted only for accounts the user controls and is authorized to use together. Preserve that warning in documentation and UI copy.

## 7. Routing and model aliases

Routing is completed once at request head, before protocol normalization:

1. Read `raw.model`; use `defaultModel` only when omitted.
2. Resolve an exact configured public alias or fixed migration compatibility alias.
3. Bind provider ID, provider type, upstream model, model policy, and compatibility profile for the request lifetime.
4. Acquire admissions using provider ID plus conversation identity.
5. Dispatch only to the bound provider.

Rules:

- Remove `resolveUpstreamModel()` and every arbitrary pass-through path.
- Unknown aliases return `400 model_not_found` without contacting an upstream.
- A known alias on an unready provider returns a safe provider-unavailable error and never reroutes.
- A missing model uses only the configured default; it never selects the first ready provider.
- `/v1/models` publishes configured public aliases whose provider is locally ready.
- Hidden aliases are accepted for compatibility but never published.
- Response model IDs always use the selected public alias, never the upstream model ID.

### 7.1 Fixed migration compatibility aliases

When the corresponding migrated Codex binding exists:

- Published: `ccl-gpt-5.6-sol-max`
- Hidden accepted aliases:
  - `ccl-gpt-5.6-sol`
  - `gpt-5.6-sol`
  - `ccl/gpt-5.6-sol`

When the corresponding migrated Cline binding exists:

- Published: `ccl-kimi-k3`
- Hidden accepted alias: `cline-pass/kimi-k3`

These aliases are deterministic compatibility rules, not user-configurable arbitrary aliases. They cannot be claimed by another model and disappear when their matching migrated binding is removed.

### 7.2 `-extra`

- Resolve an exact alias first.
- Only if exact resolution fails, parse one trailing `-extra` as the priority form of the base alias.
- The base must be a Codex model whose current metadata supports priority.
- Unsupported priority is a validation error.
- Generic providers may still receive an explicit supported `service_tier`; the compatibility suffix itself does not invent generic model capability.

### 7.3 Switching semantics

Selecting another custom model alias in Cursor is the provider switch. Do not add an “active provider” command or shared mutable selection. `default set` affects only requests that omit `model`, so an explicit Cursor selection cannot silently move billing to another provider.

## 8. Search and compaction ownership

### 8.1 Default policy

For every provider by default:

- Preserve Cursor’s client-side `WebSearch` declaration and tool choice.
- Preserve Cursor-managed compacted history.
- Do not inject OpenAI native `web_search`.
- Do not inject `context_management`.
- Do not remove Cursor search unless native Codex search is actually selected and available.

### 8.2 Codex native-search experiment

Only `codex_subscription` supports:

```json
{
  "experimental": {
    "nativeWebSearch": true
  }
}
```

When enabled and supported by the selected Codex model:

- Suppress Cursor’s competing `WebSearch` declaration and forced choice.
- Inject exactly one native `web_search` declaration.
- Preserve an explicit official native declaration without duplication.
- Honor `tool_choice: "none"` and explicitly empty tool lists.
- Preserve URL citation conversion and telemetry.
- Preserve the known Responses Lite incompatibility retry, removing only injected search for that retry.

If the selected Codex model cannot use native search, keep Cursor search instead of suppressing all search.

### 8.3 Compaction

There is no real OpenAI compaction implementation in the current repository. The allowlist excludes `context_management`, and the behavior ledger correctly records that the current endpoint rejects it.

Therefore:

- Cursor remains the only compaction owner in v0.2.0.
- Do not ship a fake, disabled, or no-op native-compaction toggle.
- Add native compaction only after a supported upstream contract passes a dedicated live E2E in a future change.

## 9. Legacy migration

Migration runs only when `config.json` does not exist. Once config exists, never silently reimport providers, models, or newly added legacy credentials.

### 9.1 Codex migration

Create:

- Name: `Codex Subscription`
- Type: `codex_subscription`
- Codex home: current/default Codex home
- Public alias: `ccl-gpt-5.6-sol-max`
- Upstream model: `gpt-5.6-sol`
- Fixed effort: `max`
- Experimental native search: `false`

The search value intentionally does not preserve the old native-search default. This is the required Cursor-owned policy cutover.

### 9.2 ClinePass migration

If any `CLINEPASS_API_KEY[_2..8]` entries exist:

- Create one provider named `ClinePass`.
- Type: `openai_chat_completions`.
- Preserve every discovered key as an external `legacy_clinepass` credential reference inside that one provider.
- Use the existing effective Cline base URL or the official default.
- Add `ccl-kimi-k3` -> `cline-pass/kimi-k3`.
- Apply `kimi_preserved_thinking`.

Never turn each legacy key into a provider. Never copy, change, or delete the legacy Keychain entries during automatic migration.

### 9.3 Removed launch flags

For v0.2.0 only:

- Continue parsing `--model`, `--effort`, and `--no-web-search` so a partially upgraded plist does not brick startup.
- If config exists, config is authoritative and each supplied removed behavior flag emits one deprecation warning.
- During first migration, valid legacy model/effort values may seed the compatible Codex binding.
- Native search still migrates to off regardless of the old search flag.
- Newly generated plists omit all three flags.
- Activation accepts and strips them when reading an old plist.
- Remove compatibility parsing in the next release.

Migration must be idempotent, private, and atomic.

## 10. Shared control operations

Create a small control layer used by CLI and app. It should expose current operations, not a generic command bus.

Each mutation:

1. Acquires the lifecycle lock.
2. Reads the newest config under the lock.
3. Applies one narrow typed operation.
4. Validates the complete candidate.
5. Performs any required verified Keychain write.
6. Atomically writes config.
7. Reads `inFlightRequests` and emits an advisory warning when nonzero.
8. Restarts the managed daemon once.
9. Reports whether a managed daemon restarted, a manual daemon stopped, or no daemon was running.

Do not add restart verification/rollback around every edit. Candidate validation, Keychain readback, and private atomic config writes are the required data-integrity boundaries. If a newly created Keychain item precedes a failed config write, delete only that newly created project-owned item as rollback.

### 10.1 Composite provider creation

`provider add` must be one transaction to avoid a provider-add -> credential-set -> model-add restart storm.

For `openai_responses` and `openai_chat_completions`, collect before writing:

- Name and type.
- Base URL.
- First credential.
- First public alias and upstream model.
- Optional Chat compatibility profile.

For `codex_subscription`, collect:

- Name.
- Codex home.
- First public alias and upstream model.
- Optional fixed effort.
- Native-search preference, defaulting off.

Validate the whole candidate before committing. Cancellation or validation failure writes no provider and causes no restart. UI creation uses the same composite operation.

Subsequent model and credential mutations remain independent operations and may each restart.

## 11. CLI contract

Keep existing lifecycle commands and add only the controls required for the provider pivot:

```text
cursor-codex-local setup [--no-tunnel]

cursor-codex-local provider add
cursor-codex-local provider list [--json]
cursor-codex-local provider edit <provider>
cursor-codex-local provider remove <provider>
cursor-codex-local provider test <provider> [--json]

cursor-codex-local credential set <provider> [<credential-id>]
cursor-codex-local credential remove <provider> <credential-id>

cursor-codex-local model add <provider>
cursor-codex-local model remove <alias>
cursor-codex-local default set <alias>

cursor-codex-local models [--json]
cursor-codex-local status [--json]
cursor-codex-local app

cursor-codex-local key copy|rotate|revoke
cursor-codex-local mode local|builtins
cursor-codex-local uninstall [--keep-config]
cursor-codex-local version [--json]
```

CLI rules:

- Commands accept provider UUID or exact unique name.
- Add/edit operations support explicit flags, with a guided interactive flow for omitted required values.
- Secret values are accepted only through hidden TTY input or stdin, never arguments.
- `credential set` adds a new labeled slot or replaces the selected project-owned slot after verified Keychain write.
- `credential remove` never removes an external legacy or Codex credential.
- `provider test` performs local validation, credential read, and authenticated `/models` discovery without generation by default. If an endpoint cannot support that test, report the limitation rather than silently issuing a paid completion.
- `models` shows public alias, provider name/type, upstream model, and readiness without exposing credentials.
- `status --json` is the machine-readable diagnostics surface; do not add `doctor`, service-log, arbitrary config, feature-set, or tunnel-configure commands.
- The app and CLI must produce the same validation and mutation outcomes because they share controls.

## 12. Transient localhost app

`cursor-codex-local app` starts a separate foreground process:

- Bind only `127.0.0.1` on an ephemeral port.
- Never add management routes to the inference/tunnel listener.
- Work while the inference daemon is stopped or restarting.
- Exit on Ctrl-C; no persistent dashboard daemon.
- Serve embedded, dependency-free HTML/CSS/JavaScript through Bun.
- Use shared control operations for every mutation.

### 12.1 Reloadable loopback UI

1. Open the plain `http://127.0.0.1:<port>/` URL.
2. Keep the URL reloadable and bookmarkable while that foreground app process is running.
3. Use no capability token, cookies, local storage, or session storage.
4. Return no secrets or private prompt/response content to the browser.
5. Rely on the loopback bind, exact Host validation, same-origin mutation checks, and the HTTP protections below rather than adding a separate login flow for a local admin panel.

### 12.2 HTTP security

- Validate exact `Host` including the selected port to prevent DNS rebinding.
- Require exact same-origin `Origin` for mutations.
- Emit no CORS headers and reject preflight/foreign origins.
- Use `Cache-Control: no-store`.
- Use a restrictive CSP with no remote assets and `frame-ancestors 'none'`.
- Preserve no-referrer, nosniff, and frame-denial headers.
- Bound methods, body bytes, JSON depth/nodes, and operation payloads.
- Reject unknown routes and generic raw-config writes.
- Return only safe credential presence/count/labels, never values.
- “Copy proxy key” instructs the local server process to write directly to macOS clipboard; the secret is never returned to JavaScript.

### 12.3 App capabilities

Overview:

- Daemon/build status.
- Local and tunnel endpoint.
- Persisted Cursor endpoint/configuration match status.
- Cursor local/built-ins mode.
- Ready-provider count and safe failure summaries.
- In-flight request count.
- Default model alias.
- Latest safe error.
- Existing aggregate token/cache/reasoning/tool/search/latency telemetry.

Providers:

- Add, edit, remove, and test.
- Group by the three provider types.
- Show readiness and safe reason.
- Show public models, upstream mappings, and hidden compatibility aliases.
- Show available/total credential count and labels, never values.
- Add/replace/remove project credentials.
- Show Codex home/model-cache health.
- Toggle Codex native search.

Models/routing:

- Add/remove model mappings.
- Set default.
- Explain that Cursor model selection determines provider and billing routing.

Activity:

- Existing bounded recent-response telemetry with provider attribution.
- Transport and continuation where applicable.
- Cache/reasoning usage.
- Tool and search ownership.
- Quota snapshots where available.
- Never prompts, response content, arguments, conversation IDs, tokens, or credentials.

Runtime controls:

- Gracefully quit a running Cursor, apply the active HTTPS tunnel, configured public aliases, default model, and custom-API flag to Cursor's private application-state database, then reopen Cursor.
- Preserve unrelated Cursor state, reject stale runtime and untrusted/symlinked DB paths, serialize with the helper, abort before writing if Cursor cannot quit, and reopen Cursor after a post-quit synchronization failure.
- Switch Cursor local/built-ins mode.
- Copy/rotate/revoke proxy key with explicit destructive confirmation where applicable.
- Display mutation/restart outcome.

Activation, tunnel installation, and uninstall remain terminal lifecycle operations because they replace or remove the executable serving the app. The app should display the exact relevant terminal command instead of modifying its own installation.

Accessibility is required: semantic headings/forms/tables, explicit labels, keyboard operation, visible focus, status announcements, no color-only state, sensible error focus, and reduced-motion support.

## 13. Readiness

### 13.1 Provider readiness

Each provider runtime reports:

- `ready` or `unready`.
- Safe reason code/message.
- Available and total credential counts where applicable.
- Configured public aliases.

Hard unready conditions include:

- No usable credential.
- Unreadable/invalid Codex auth.
- Missing required Codex model metadata.
- Every API credential marked dead after durable `401`/`403` failures.
- Invalid provider-local runtime construction.

Do not mark a provider unready for:

- `429` or credential cooldown.
- Temporary network failure.
- Transient upstream `5xx`.
- One request failure.

This avoids flapping Cursor API mode for transient service conditions.

### 13.2 Process readiness

Fresh startup with zero ready providers:

- Keep local process health/runtime information available.
- Do not start the public tunnel.
- Do not enable Cursor custom API mode.
- Report provider reasons through status/app/runtime.

Transition from one-or-more ready providers to zero:

- Runtime becomes not-ready.
- Call `cursorApiMode.setEndpoint(null)`.
- The desktop helper must also disable custom mode instead of yielding indefinitely.

Transition from zero to one-or-more:

- Restore ready state.
- Restore the endpoint only when it still matches Cursor’s configured base URL.

Known alias + unready provider returns provider unavailable without rerouting. Transient quota/cooldown does not count as zero readiness.

## 14. Runtime and telemetry compatibility

### 14.1 Keep `schemaVersion: 1`

Do not bump runtime schema version. Every required addition is backward-compatible and optional:

- `status` adds `draining`; old readers already require exact `ready` and therefore treat it as not-ready.
- `inFlightRequests`.
- `defaultModel`.
- Safe provider summaries.
- Provider-attributed quota snapshots.
- `providerId` and `providerType` on response telemetry.

Requirements:

- Keep `schemaVersion: 1` in `src/types.ts`, `src/runtime.ts`, and extension types.
- New readers tolerate old runtime files with none of the new optional fields.
- Old readers continue to understand the required v1 core.
- Do not add a runtime migration.

This removes an unnecessary schema incompatibility, but it does not replace build identity protection: the extension separately checks that proxy/helper build IDs match. Transactional activation remains the defense against a partially upgraded binary/VSIX pair.

### 14.2 Telemetry

Do not redesign telemetry storage.

- Retain the latest 512 bounded response records and existing totals.
- Add provider ID/type attribution.
- Attribute quota snapshots to the provider that emitted them.
- Populate applicable Chat latency/usage/output fields.
- Use `null`/false for Codex-only transport, continuation, turn-state, native-search, and replay fields when inapplicable.
- Generic Responses reports encrypted-reasoning replay just like Codex Responses.
- The extension labels the latest provider rather than assuming every response is Codex.
- The app may derive provider-filtered views from the bounded records; do not add an analytics database.
- Continue excluding content, tool arguments, identifiers, credentials, turn state, and cache keys.

## 15. Extension readiness correction

The symmetric-disable fix is small but spans two guards in `extension/src/extension.ts`.

Current failure:

- `checkAndFix()` returns when the proxy is not ready before invoking reconciliation.
- `reconcileCursorApiMode()` also returns when local mode is requested and the proxy is not ready.
- `shouldToggleCursorApiMode()` is symmetric only when it receives `null`/unavailable runtime; `cursorEndpointMatches()` itself does not inspect readiness.

Required behavior:

```ts
const usableRuntime = localMode && proxyIsReady(runtime, now, staleMs)
  ? runtime
  : null;
```

- On not-ready state, `checkAndFix()` must invoke reconciliation before returning.
- `reconcileCursorApiMode()` must not return solely because local mode is selected and runtime is unready.
- Both the decision and desired value use `usableRuntime`, not raw runtime.
- Ready build-mismatch behavior remains the existing update-pending path.
- Recovery re-enables only after readiness and endpoint matching both pass.

Tests must cover ready -> error, ready -> draining, stale/missing runtime, error -> ready, endpoint mismatch during recovery, helper leader/nonleader behavior, and helper-absent fallback.

## 16. In-flight gauge and restart contract

Expose `RequestAdmissions` global count through one narrow callback/getter and write it to runtime. The count is a courtesy warning only:

- Nonzero warns that a request is certainly active.
- Zero does not prove conversation safety because Cursor tool loops have gaps between requests.
- Do not block mutation solely on this value or claim zero is safe.

Configuration changes use restart, not hot reload.

Documented user contract:

> Configuration changes restart the bridge. Apply them between tasks. Active requests receive up to 10 seconds to finish; requests exceeding that deadline may be terminated. A restart between requests normally remains usable, but clears encrypted-reasoning replay, Codex turn routing, transport continuation, credential affinity, and cooldown state, so the following turn may lose reasoning or cache continuity.

A restart between requests normally degrades continuity rather than rejecting the next request solely because replay is empty. A request still active after the deadline can fail or be cut.

## 17. Graceful shutdown and lifecycle deadlines

Define shared relationships:

```text
DRAIN_TIMEOUT_MS               = 10_000
LAUNCHD_EXIT_TIMEOUT_SECONDS   = 15
DIRECT_PROCESS_STOP_TIMEOUT_MS = 15_000
LAUNCHD_REMOVAL_TIMEOUT_MS     = 20_000
```

Shutdown order in `src/main.ts`:

1. Quiesce tunnel supervision so shutdown cannot publish readiness or spawn a replacement; the current data tunnel remains alive.
2. Mark runtime `draining`.
3. Disable the Cursor endpoint.
4. Call `server.stop()` so no new work is accepted.
5. Keep the current tunnel and all provider transports alive while requests drain for at most `DRAIN_TIMEOUT_MS`.
6. On timeout, `await server.stop(true)`.
7. Stop the tunnel only after the server drain/force step.
8. Close Codex WebSocket pools and other provider transports only after drain.
9. Stop Cursor fallback reconciliation and heartbeat.
10. Release process resources and locks.

Lifecycle changes:

- Add plist `ExitTimeOut` of 15 seconds.
- Derive direct-process and all launchd-removal waits from the shared drain relationship.
- Update both removal waits in `scripts/activation.ts` and the command-side wait in `src/commands.ts`.
- A directly managed process receives `SIGTERM`, then `SIGKILL` if still alive at its deadline, followed by a bounded exit verification.
- Do not merely throw while leaving the process alive.
- Keep `launchctl kickstart -k` as the managed restart path; current macOS behavior delivers `SIGTERM` before replacement and must be covered by the disposable LaunchAgent integration check.
- Ten seconds is deliberately a short lifecycle-latency tradeoff for requests near completion, not a promise to save long reasoning streams.

## 18. Activation and setup

Update setup/activation so Codex is no longer a global prerequisite:

- `setup` prepares installation identity, proxy bearer, helper, and migration/config without requiring the default Codex auth/model cache.
- Activation succeeds only after at least one configured provider is locally ready and authenticated `/v1/models` publishes at least one expected configured alias.
- Do not hardcode `ccl-gpt-5.6-sol-max` as the activation success criterion.
- If no provider is ready, do not tunnel or enable Cursor mode; activation reports the safe provider reasons and rolls back the installation transaction as appropriate.
- Preserve existing artifact digest, build identity, helper identity, atomic installation, previous-plist, and previous-artifact rollback behavior.
- Persistent run arguments shrink to process/network settings only: port, tunnel mode/ID/URL, and verbose state.
- Old model/effort/search flags are tolerated and stripped for this release as described in migration.
- Add plist `ExitTimeOut` and align removal waits.
- Bump root and extension versions together to `0.2.0`.

## 19. Uninstall ownership

Default `uninstall` remains complete project removal:

- Restore Cursor built-ins.
- Stop the service.
- Remove launch agent, helper, CLI symlink, installed artifacts, config, runtime, logs, and proxy bearer.
- Remove every project-owned provider credential referenced by config.

Never remove:

- Any Codex home/auth/cache.
- Legacy `CLINEPASS_API_KEY*` entries.
- Any other external credential.

`uninstall --keep-config` preserves:

- `config.json`.
- Installation identity needed by the preserved config.
- Project-owned provider credentials.

It still removes service, helper, binary, runtime state, logs, symlink, and proxy bearer. Clearly confirm destructive credential removal in the default interactive path; support the existing explicit noninteractive lifecycle where required by tests/activation without exposing secrets.

## 20. Dependency-ordered implementation gates

All gates happen in one implementation run. Keep the worktree passing at each boundary.

### Gate 0: Baseline and trace

- Read current instructions and check the worktree.
- Run the smallest decisive current tests, then baseline typecheck/build.
- Record any pre-existing failure before editing.
- Trace every caller before changing shared request/model/auth/runtime contracts.

### Gate 1: Config, credential store, controls, migration

Implement:

- Strict provider config union/parser/store.
- Project provider credential Keychain store.
- Shared typed control operations.
- Composite provider creation.
- Legacy Codex/Cline migration.
- One-release removed-flag compatibility.
- Credential ownership and uninstall semantics.

Gate passes when focused config, Keychain-mock, migration, mutation, and uninstall tests pass.

### Gate 2: Provider registry and protocol separation

Implement:

- Exact alias registry and compatibility rules.
- Provider-scoped runtime/state construction.
- Shared Responses replay/codec separated from Codex metadata.
- Codex transport binding with per-home auth/cache.
- Standard Responses HTTP transport.
- Generalized API credential pool/client.
- Standard Chat codec and optional Kimi profile.

Gate passes when provider, replay, transport, pool, and conversion tests pass independently.

### Gate 3: Server routing and policy cutover

Implement:

- Registry resolution at request head.
- Remove the ClinePass early return.
- Remove arbitrary model passthrough.
- Provider-scoped identity/admissions/replay.
- Dynamic `/v1/models`.
- Cursor-owned search default and Codex native-search opt-in.
- Compatibility and `-extra` behavior.
- Provider-attributed errors/rate limits/telemetry.

Gate passes when authenticated HTTP boundary tests exercise all three provider types and all routing failures.

### Gate 4: Readiness, runtime, extension, lifecycle

Implement:

- Independent provider readiness and zero-ready transitions.
- Additive runtime-v1 fields.
- In-flight gauge.
- Extension symmetric disable/recovery.
- Graceful shutdown ordering and shared deadlines.
- Plist/direct-process lifecycle changes.

Gate passes when readiness transitions and both graceful/forced shutdown paths are proven.

### Gate 5: CLI

Implement the locked command surface over shared controls, including composite add, safe secret input, status JSON, restart outcomes, and compatibility warnings.

Gate passes when command parsing, mutation, secret handling, restart count, and JSON output tests pass.

### Gate 6: Localhost app

Implement the transient loopback server, reloadable plain URL, narrow API, controls, insights, and accessible UI without adding a frontend dependency.

Gate passes when app HTTP/security/control tests and browser acceptance pass.

### Gate 7: Activation, packaging, docs

Update activation/build assumptions, versions, README files, and behavior ledger. Preserve source-only release and transactional activation guarantees.

Gate passes when activation/packaging tests and compiled artifact inspections pass.

### Gate 8: Complete verification

Run every automated layer and the full manual-local checklist below. Fix failures before declaring completion.

## 21. Mandatory automated test matrix

### 21.1 Config and migration

- All three valid provider types.
- Unknown fields, malformed IDs, invalid names/aliases/URLs, duplicate names/aliases, excessive credentials.
- Default-model invariants.
- Composite provider add writes once and restarts once.
- Cancellation/failure writes nothing and removes only newly created project credentials.
- Config-present migration is a no-op.
- Codex migration creates max alias with native search off.
- Cline migration creates one provider with the full legacy pool and Kimi profile.
- Repeated migration is idempotent.
- Old launch flags parse, warn, and are stripped from new plists.
- Legacy/external credentials are never deleted.

### 21.2 Routing

- Exact public alias routes to the bound provider/model.
- Missing model uses only configured default.
- Unknown model reaches no upstream.
- Known alias + unready provider does not reroute.
- Codex hidden aliases route but are not published.
- Cline hidden alias routes but is not published.
- Exact alias resolution precedes `-extra` parsing.
- Unsupported `-extra` fails.
- Public response model ID remains the alias.
- Same upstream model on two providers stays state-isolated.

### 21.3 Codex subscription E2E

- Cursor-shaped request normalization.
- Streaming and non-streaming responses.
- Complete tool call/output loop.
- Encrypted-reasoning replay.
- Turn state within one user turn only.
- Responses Lite transformations.
- WebSocket continuation and HTTP fallback.
- Cache controls and invalid-reasoning repair.
- Native search off preserves Cursor search.
- Native search on suppresses only the competing Cursor declaration.
- Known Lite search fallback.
- Per-Codex-home auth/model cache and distinct derived refresh locks.
- Quota and response telemetry attribution.

### 21.4 OpenAI Responses E2E

- Standard `<baseUrl>/responses` path and bearer headers.
- No Codex account/originator/Lite/turn-state/WebSocket headers.
- Chat-shaped and Responses-shaped input.
- Streaming and non-streaming mapping.
- First request returns encrypted reasoning plus a function call.
- Cursor’s next function-call-output request receives exact-anchor encrypted-reasoning replay.
- Replay is provider-scoped.
- Incomplete call/output pairs do not replay.
- Invalid encrypted reasoning strips once and retries before output.
- Generic Responses receives no Codex client metadata.
- Tool mapping, terminal enforcement, usage, cancellation, redirects, errors, and credential failover.

### 21.5 OpenAI Chat Completions E2E

- Standard `<baseUrl>/chat/completions` path.
- Chat-shaped and Responses-shaped input.
- Streaming and non-streaming mapping.
- Function, custom grammar, namespace, tool-search, and multimodal tool outputs.
- Standard profile does not add Kimi placeholders or remap effort.
- Kimi profile preserves reasoning and satisfies tool-call requirements.
- Migrated Cline alias/pool behavior.
- Pre-output failover, cooldown, dead key, exhaustion, no midstream failover.
- Redirect, timeout, size, invalid JSON/SSE, and cancellation behavior.

### 21.6 Readiness/runtime/extension

- Independent provider readiness.
- Missing one credential does not block another available pool credential.
- `401`/`403` exhaustion marks only that provider unready.
- `429`, cooldown, network, and transient `5xx` do not flap readiness.
- Fresh zero-ready startup does not tunnel or enable Cursor mode.
- Runtime ready -> error/draining disables helper-present and helper-absent modes.
- Recovery re-enables only on endpoint match.
- Runtime remains schema version 1.
- New readers accept old runtime without optional fields.
- Old v1-core readers still treat additive runtime as valid.
- Provider attribution appears without content leakage.
- In-flight count increments/releases on success, validation failure, upstream failure, cancellation, and stream completion.

### 21.7 Lifecycle

- Graceful stop refuses new requests but lets a near-complete request finish.
- Drain timeout forces the server.
- Tunnel remains alive throughout drain.
- Provider transports close only after drain/force.
- Runtime reports draining.
- Plist contains `ExitTimeOut = 15`.
- Direct and launchd waits follow shared timeout relationships.
- Direct-process timeout escalates to `SIGKILL` and verifies exit.
- Mutation warning is advisory and restart occurs once.
- Between-turn continuity loss is documented, not hidden.

### 21.8 CLI and app

- Every locked CLI command and invalid usage.
- Provider name/ID resolution.
- Secret accepted through TTY/stdin and absent from argv/logs.
- `status --json` stable safe projection.
- App binds only loopback and separate from inference.
- Wrong Host, missing/wrong mutation Origin, CORS preflight, unknown route/method, oversized/deep payload all fail closed.
- The reloadable app uses no token, cookies, or persistent browser storage.
- Snapshot contains no secrets.
- All UI controls call shared operations and produce the same results as CLI.
- Cursor configuration status exposes only the targeted safe projection; apply requires a fresh matching ready runtime and HTTPS tunnel, gracefully restarts a running Cursor around the write, rejects untrusted/symlinked DB paths, preserves unrelated nested state, appends aliases, selects the default, and is idempotent.
- Proxy-key copy returns status only while the process writes clipboard directly.
- Accessibility/client-state logic has focused tests where it can be pure.

### 21.9 Activation/uninstall/release

- Activation accepts any expected ready configured alias, not only Codex max.
- No-ready activation fails safely and restores previous installation.
- Optionless upgrade preserves only supported network/process options.
- Old behavior flags are tolerated and stripped.
- Helper/proxy build identity and artifact digest checks remain.
- Default uninstall removes project config/credentials but never external ones.
- `--keep-config` retains config/identity/project credentials only.
- Source-only release checks and artifact licenses/notices remain valid.

## 22. Verification layers

Do not mix portable automation, macOS integration, manual browser acceptance, and live-provider calls into one ambiguous claim.

### 22.1 Portable automated gate

Add a deterministic `test:e2e` script using production handlers and local fake upstreams. It must require no network, Keychain, launchd, Cursor, Cloudflare, or browser.

Final portable gate:

```bash
bun test
bun run typecheck
bun run test:e2e
bun run build
bun run check
git diff --check
```

Make `bun run check` include every deterministic release-blocking test without invoking external services or user UI.

### 22.2 Automated macOS integration gate

Add or run a separate `test:macos-e2e` layer using disposable resources only:

- Disposable Keychain integration.
- Unique temporary LaunchAgent label, app directory, plist, and logs.
- Actual `SIGTERM`, graceful drain, `ExitTimeOut`, restart, and force escalation.
- Compiled CLI `version --json` and config/migration smoke.
- Automated VSIX archive/build-identity/content inspection.
- Browser-launch command construction proving the plain reloadable URL is opened.

Never touch the production launch label, installed config, real provider credentials, real Cursor mode, or the user’s normal Keychain items.

### 22.3 Manual local acceptance checklist

Complete in the same implementation session and record results:

- Launch `cursor-codex-local app` in a real browser.
- Reload the plain URL and confirm the app remains usable.
- Apply the active bridge configuration, confirm only the intended Cursor state fields changed, confirm Cursor restarted, and verify the endpoint, model list, and default selection.
- Inspect CSP, headers, Host/Origin enforcement, and absence of secret responses.
- Use keyboard-only navigation to add/edit/test/remove provider data through a disposable setup.
- Verify validation errors focus/announce correctly and state is not color-only.
- Check narrow/wide layout and reduced motion.
- Install the packaged helper in Cursor and verify ready/error/draining/recovery behavior.
- Confirm one composite provider creation causes one daemon restart.
- Confirm the app remains available while the inference daemon restarts because it is a separate process/listener.

### 22.4 Opt-in live-provider checks

Run only with available credentials and explicit authorization, in the same implementation session when possible:

- Existing Codex live E2E, updated for Cursor-search default and explicit native-search coverage.
- OpenAI Responses live smoke including encrypted-reasoning tool continuation when the selected model supports it.
- OpenAI Chat/Cline live smoke.
- Named or quick-tunnel boundary check.

Report every unrun live check explicitly. Hermetic E2E for all three provider types remains mandatory regardless.

## 23. Documentation and behavior-ledger updates

Update:

- `README.md`
- `extension/README.md`
- `docs/behavior-ledger.md`
- Root and extension package versions/descriptions where needed.

The ledger must explicitly record:

- Fixed provider registry and exact alias routing.
- No arbitrary upstream passthrough.
- Per-provider credential pooling and no cross-provider failover.
- Shared encrypted-reasoning replay for both Responses provider types.
- Cursor-owned search/compaction default.
- Codex-only experimental native search.
- `context_management` remains rejected.
- Global max-only policy replaced by configured aliases while retaining legacy max compatibility aliases.
- Tunnel-exposed management remains rejected.
- Transient reloadable plain-loopback app is accepted as a deliberate security-posture amendment.
- Backward-compatible additive runtime-v1 fields.
- Per-provider readiness and zero-ready Cursor-mode behavior.
- Composite provider creation and restart contract.
- Graceful drain ordering/deadlines and between-turn continuity limitation.
- Project versus external credential deletion ownership.

README data-handling/security sections must name the new OpenAI API recipients, Keychain ownership, localhost app threat model, and the absence of prompt/content persistence.

## 24. Locked non-goals

Do not add in this run:

- Cross-provider failover.
- Mutable global active provider.
- Automatic provider choice by availability, price, quota, or latency.
- Hot reload.
- Persisted encrypted-reasoning or cooldown state.
- Generic plugin/provider framework.
- Dynamic third-party provider modules.
- Arbitrary upstream model passthrough.
- Arbitrary custom headers or credential-bearing URL fields.
- Tunnel-exposed management routes.
- Persistent dashboard daemon.
- Telemetry database, prompt logging, or response-content history.
- Fake OpenAI compaction or `context_management`.
- UI-driven activation, tunnel installation, service logs, or uninstall.
- New frontend/runtime dependencies when Bun and embedded static assets suffice.
- Separate v0.2/v0.3 delivery.

## 25. Fresh-session startup checklist

The next implementation session should:

1. Read this document and `docs/behavior-ledger.md` fully.
2. Check for repository/local instructions and inspect `git status` before editing.
3. Reconfirm current tests and package scripts; do not rely on historical test counts.
4. Create a `codex/`-prefixed feature branch if the user requests branch creation or implementation begins under normal branch workflow.
5. Run baseline focused tests/typecheck/build and record any pre-existing failure.
6. Start at Gate 1 and keep each gate passing before proceeding.
7. Preserve unrelated user changes and avoid broad formatting/refactors.
8. Use one shared control implementation for CLI/app from the start.
9. Add focused regressions with each nontrivial behavior rather than postponing tests to Gate 8.
10. Do not stop after code compiles; complete every mandatory automated and manual-local gate.
11. Report exact live checks not run and why.
12. Finish by reconciling this plan, behavior ledger, README, tests, and actual shipped behavior.

The work is not complete until the observable definition of done and all mandatory verification layers above are satisfied.

## 26. Implementation reconciliation (2026-08-02)

Implementation was completed on `codex/provider-pivot-v0.2.0` in the gate order above:

- Added the strict v1 provider config, one-time legacy migration, provider-owned Keychain credentials, shared CLI/app controls, and composite restart behavior.
- Added fixed Codex Responses, standard OpenAI Responses, and standard OpenAI Chat Completions transports with exact alias routing, provider-local credential pools, full internal cooldowns, bounded pre-output failover, and no cross-provider fallback. Unreadable credential slots are isolated when a healthy sibling remains.
- Moved every production and HTTP-test request through the provider registry. Request selection, models, readiness, rate-limit attribution, conversation replay, provider-ID-plus-conversation admissions across aliases, and runtime state are provider-scoped; the legacy server path and arbitrary model passthrough are gone.
- Added live Codex auth/model-cache revalidation, readiness only after the current auth snapshot is captured, durable HTTP or streamed auth-rejection handling, zero-ready recovery, deferred/retried tunnel publication, ongoing public-boundary tunnel verification with replacement when a quick-tunnel hostname dies behind a still-running `cloudflared`, symmetric Cursor-mode disablement, in-flight accounting on every exit path, and verified graceful/forced shutdown ordering.
- Added semantic Codex validation before provider/model writes, transactional Keychain/config rollback for credential replacement/removal, preserved configured Cline credential IDs, bounded complete secret reads, strict provider-name control/separator rejection, internally locked mutable lifecycle actions, and efficient runtime-backed model status.
- Preserved explicit tool disabling, narrowed Responses failover preflight to events the mapper can actually expose, and retained full provider retry delays internally while bounding client-facing `Retry-After`.
- Added provider, credential, model, default, status, and transient loopback-app controls. The app includes a first-class live Cursor control panel, bounded content-free Overview and Activity insights, guarded/idempotent Cursor DB synchronization for the active tunnel, aliases, default, and custom-API flag, a reloadable plain loopback URL, a fresh CSP nonce even on rejected Host requests, exact loopback Host/Origin checks, no CORS, no-store responses, bounded input, no secret-bearing responses, visible lifecycle outcomes, and an accessible two-step provider deletion flow with replacement-default input and error focus. Daemon startup and tunnel/provider recovery now apply stale Cursor configuration automatically in local mode after the active bridge-request count reaches zero.
- Added graceful draining, bounded LaunchAgent shutdown, activation option migration, and ownership-aware uninstall behavior.
- Updated package/extension version and descriptions to 0.2.0, READMEs, and the behavior ledger.

Deterministic verification completed:

- `bun run check`: 405 passed, 1 intentionally skipped disposable-Keychain test, and 0 failed across 406 portable-suite tests; the explicit provider/protocol/security/lifecycle E2E subset passed 375/375. TypeScript checking and signed binary/VSIX builds passed with build ID `693c21dc5ede49345b3c4eb5e2cba4013a6da3bb8e3c2e8535f85acb63d6ebe7`.
- `bun run test:macos-e2e`: 32/32 tests passed, including the disposable Keychain integration. The additional disposable macOS harness passed real compiled-CLI legacy migration, persisted v1-config inspection, VSIX identity/content, reloadable app launch, an active compiled-daemon request through `draining` and graceful LaunchAgent replacement, direct-process `SIGKILL` escalation, `ExitTimeOut=15`, and forced-removal checks.
- `git diff --check`: passed.
- `bun run release:check` correctly rejected the current uncommitted audit worktree with `source releases require a clean Git worktree`; rerun this provenance gate after the reviewed changes are committed on the canonical clean tag.

Manual local-browser acceptance used the in-app browser against disposable controls/config/credentials and the activated production controls. It confirmed plain-URL reload; the first-class Cursor panel with synchronized state, automatic-recovery status, active/saved endpoint, API mode, all three aliases, default selection, repair/built-ins/refresh controls; complete Overview and Activity attribution; add/edit/test/remove behavior; the keyboard-focusable semantic control surface and focused/announced invalid-input errors; displayed provider/credential identifiers without secrets; the historical in-flight restart warning; 1200-pixel and 500-pixel layouts; reduced-motion CSS under browser emulation; and app availability across mocked inference-daemon restarts. The provider removal flow completed through the accessible two-step confirmation, including the missing-replacement error focus and successful replacement-default transaction. A real running-Cursor probe proved that a DB-only update is overwritten by stale reactive state; guarded synchronization therefore quits Cursor, waits for exit, performs the update, and reopens it. A production activation rotated the quick tunnel from `donors-…` to `wanna-…`; with zero in-flight requests, the new daemon automatically restarted Cursor and persisted the replacement endpoint, enabled API mode, all three aliases, and `ccl-deepseek-v4-flash` as the selected default without an admin click. Automated boundary tests additionally verified fresh response CSP nonces and other security headers, Host/Origin rejection, no CORS/preflight access, request bounds, visible lifecycle action outcomes, shared lifecycle actions, and secret-free responses.

Packaged-helper acceptance installed the v0.2.0 VSIX and verified its identity and startup activation declaration. Cursor 3.14.7 listed the helper but did not record a live helper window/heartbeat during the final standalone Agent smoke. The daemon's helper-absent fallback remained authoritative: it synchronized and recovered Cursor's private API-mode state and active tunnel endpoint without exposing management routes. A real active request held the managed production daemon in `draining`, completed with the expected HTTP 400 after release, and allowed LaunchAgent replacement to recover ready on a new PID. The production runtime, provider config, and Keychain credential references were restored after each probe. Helper activation in this Cursor window type remains unverified and must not be claimed as a working control path.

Opt-in live verification completed with the user's authorization:

- The 12-call Codex suite passed after one transient websocket-close retry: exactly 12 logical and 12 upstream calls, 10 websocket and 2 HTTP transports, max-only routing, tool/custom-tool/media/cache/native-search/citation/websocket-continuation/rate-limit/telemetry coverage, and no duplicate hidden retries.
- The configured ClinePass Chat provider passed exact-marker non-streaming and streaming calls. The generic provider live runner reported OpenAI Responses as an explicit skip because no ready `openai_responses` instance or credential is configured; its hermetic transport, encrypted-reasoning replay, failover, and routing E2E coverage passed.
- The quick Cloudflare tunnel boundary passed health/build/nonce/no-store/no-CORS checks, unauthenticated model rejection, and authenticated model access. A later real failure exposed a removed quick-tunnel DNS record while `cloudflared` remained alive; the daemon now probes the public boundary, retires that zombie process, and publishes a verified replacement URL.
- Real Cursor Agent requests selected `ccl-deepseek-v4-flash`. The first returned the exact marker `CCL_DEEPSEEK_SMOKE_OK` in 3.148 seconds. After repairing the expired tunnel and applying its replacement URL through the admin app, the user's actual `/loop` request completed a 27,079-input-token, two-tool-call turn in 2.605 seconds and continued running repo exploration/subagents without a network error. Both produced content-free runtime records attributed to `openai_chat_completions` / `deepseek-v4-flash`.
- Paid direct Kimi probes through the activated bridge accepted 512,091 and 900,093 input tokens. The 900K request returned HTTP 200 in 163.279 seconds, proving that the provider and bridge operate beyond 200K under the declared one-million-token capability. An authenticated local and tunnel `/v1/models` probe published `context_window: 1000000` while preserving unauthenticated rejection.
- A fresh real Cursor Agent task manually selected `ccl-kimi-k3`, synchronized its private Max Mode flag, and returned the exact marker `CCL_KIMI_MAX_MODE_OK`. Runtime telemetry attributed the successful 21,590-input-token request to ClinePass / `cline-pass/kimi-k3`, with one HTTP 200 upstream attempt, 3,328 cached tokens, 37 reasoning tokens, provider-reported cost, and first-output/total latency. Cursor's Context Usage panel nevertheless showed `~21.6K / 200K Tokens`; the private flag and bridge metadata do not override Cursor 3.14.7's client-managed custom-model ceiling. Production was restored to `ccl-deepseek-v4-flash` after the probe.
- The localhost admin app was exercised against the production controls, including an intentionally overlapping model-settings save and default-model mutation. A discovered same-process lifecycle-lock race was fixed by serializing operations on the shared controls instance; both overlapping actions then completed in order without `another cursor-codex-local process is running`.
- The final activated build `693c21dc5ede49345b3c4eb5e2cba4013a6da3bb8e3c2e8535f85acb63d6ebe7` passed a fresh request through its current public Cloudflare tunnel: HTTP 200, exact marker `CCL_FINAL_BUILD_E2E_OK`, and content-free usage telemetry on `ccl-deepseek-v4-flash`.

## 27. Real-run telemetry and recovery closure (2026-08-03)

A 307-response real Cursor run on `ccl-deepseek-v4-flash` exposed three operational gaps that deterministic success-only checks did not cover:

- A second quick-tunnel rotation occurred while automatic synchronization was quitting Cursor. The pre-quit runtime snapshot became stale, synchronization failed, and the one-shot recovery path did not retry. Automatic synchronization now refreshes the runtime target after Cursor exits and keeps unavailable or failed work pending on a bounded delay. Safe CLI status now includes Cursor synchronization and an end-to-end verdict.
- The run had a missing request ordinal because cancellation and streamed failures emitted no terminal record. Every routed request now emits exactly one content-free terminal outcome (`completed`, `client_aborted`, `request_error`, or `upstream_error`) with safe status/code, request bytes, and attempts. Runtime totals separate completed, aborted, request-error, and upstream-error counts.
- Parallel Cursor work made aggregate prompt sawteeth and cumulative-input amplification ambiguous. Runtime telemetry now persists only ordinal branch numbers; bounded branch fingerprints remain in memory and are never written. Admin run summaries report branch count and request bytes. Provider cost is counted and shown only when the upstream reports it; absent cost is explicitly unavailable.
- A real model-picker smoke showed that `userAddedModels` and global composer fields are not enough to control Cursor's next Agent model: Cursor also persists enabled/disabled override lists, model-usage timestamps, and a separate `composerData:empty-state-draft` model. Synchronization now requires every bridge alias to be added and enabled, removes bridge aliases from the disabled list, refreshes the configured default's usage timestamp, and updates only that exact empty draft's model while preserving unrelated model/draft state. A real Kimi request and stale Kimi empty draft provide the setup for activation to repair back to DeepSeek without a manual picker change; existing non-empty tasks correctly retain their original model.

Live OpenCode Go probes accepted 250,090 and 500,090 input tokens through the bridge and 900,090 and 1,000,090 input tokens directly at the configured `deepseek-v4-flash` endpoint. The production alias therefore declares a conservative 1,000,000-token `live_probe` context capability dated 2026-08-03 and requests Cursor Max Mode. This changes bridge admission/diagnostics and Cursor's private flag; it does not override Cursor 3.14.7's observed 200K custom-model client ceiling.

Final real-Cursor acceptance intentionally left the exact empty draft on `ccl-kimi-k3`, then activated the repaired synchronization. It restarted Cursor, updated the rotated tunnel, enabled all three aliases, removed every bridge alias from the disabled list, and changed both global composer and empty-draft state to `ccl-deepseek-v4-flash` with Max Mode. The reopened empty Agent visibly selected DeepSeek and the picker listed all three aliases. Final audited build `9c85b144ffa9968f2e9b8247aa09226284e4c433264d376c9b4b931b30bb8b80` returned exact real-Cursor marker `CCL_CURSOR_9C85_FINAL_OK`; content-free telemetry recorded one HTTP 200 OpenCode Go attempt, 22,665 input / 38 output / 16,768 cached / 25 reasoning tokens, 1,000,000 configured context, 2,268 ms first output, and 2,588 ms total. A subsequent raw TCP disconnect emitted exactly one `client_aborted` terminal record with one aborted upstream attempt and zero leaked in-flight requests; a fresh tunnel request then returned exact marker `CCL_EACB_FINAL_OK` on the same build.
