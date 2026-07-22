# Behavior ledger

Pinned research revisions:

- openai/codex `9fc715c0861c956c894a91890b78dc05b304ba29`
- Ungate `13af0434d507f3bf64a8d87c3377d5b21574811d`
- codex-cursor `75c497684f1a16dc315b76451c6dfa866e8b1f39`
- CLIProxyAPI `36b45d57a3e804b9dfcee307e5d7b3e8cea5acfc`

| Behavior | Source | Failure prevented | Local regression | Decision |
|---|---|---|---|---|
| Responses bodies accepted on `/v1/chat/completions` | codex-cursor; CLIProxyAPI handler | Cursor version-dependent shape rejected | `tests/request.test.ts` | Include |
| Direct Responses normalization | codex-cursor | Loss of custom tools/reasoning through double conversion | `tests/request.test.ts` | Include |
| Chat `messages` fallback | CLIProxyAPI; codex-cursor PR #4 | Older Cursor request rejected | `tests/request.test.ts` | Include |
| Lift system/developer content to `instructions` | codex-cursor | `Instructions are required` | `tests/request.test.ts` | Include |
| Current Responses Lite transformation (`additional_tools`, developer context, `reasoning.context=all_turns`) | current Codex model metadata and client | Current models reject or lose dynamic tool context | `tests/models.test.ts`, `tests/request.test.ts`, `tests/conversation-state.test.ts`, `scripts/live-e2e.ts` | Include only when selected-model metadata requires it |
| Flatten nested function tools | Ungate `build-body.ts` | `tools[0].name` missing upstream | `tests/request.test.ts` | Include |
| Preserve custom grammar tools | codex-cursor | Cursor `ApplyPatch` disappears | `tests/request.test.ts`, `tests/response.test.ts` | Include |
| Pair calls/outputs and remove orphans | CLIProxyAPI request tests | Invalid tool history | `tests/request.test.ts` | Include |
| Deterministic 64-character IDs | CLIProxyAPI `codex_input_ids.go` | Upstream maximum-length rejection | `tests/ids.test.ts`, `tests/request.test.ts` | Include |
| Collision-safe tool names and reverse mapping | CLIProxyAPI issue corpus | Invalid or colliding MCP tool names | `tests/ids.test.ts` | Include |
| Validate encrypted reasoning transport | CLIProxyAPI signature validator | `thinking_signature_invalid` | `tests/reasoning.test.ts`, `tests/upstream.test.ts` | Include |
| Strip orphan reasoning IDs under `store:false` | CLIProxyAPI executor | Non-persisted item lookup fails the request | `tests/reasoning.test.ts`, `tests/upstream.test.ts` | Include |
| Request, expose, and replay encrypted reasoning with `store:false` | OpenAI Responses migration guide; Cursor Codex harness; CLIProxyAPI replay cache | Tool-loop and multi-turn reasoning continuity is lost through the Chat bridge | `tests/conversation-state.test.ts`, `tests/server.test.ts`, `tests/response.test.ts`, `scripts/live-e2e.ts` | Include with bounded model/cache/exact-prefix-anchored memory; do not invalidate replay when dynamic tools change |
| Current `session-id`, `thread-id`, legacy `session_id`, and body `prompt_cache_key` identities | current Codex; codex-cursor; CLIProxyAPI #2373 | Cache misses, unstable turn identity, and transport-version drift | `tests/upstream.test.ts` | Include canonical session/thread metadata; use prompt cache identity as fallback |
| `x-codex-turn-state` is sticky only within one user turn | current Codex client and turn-state suite | Same-turn routing changes or stale state leaks into the next turn | `tests/conversation-state.test.ts`, `tests/server.test.ts`, `tests/upstream.test.ts` | Include |
| Current Codex turn metadata in body and compatibility headers | current Codex `responses_metadata.rs` | Turn identity and sticky routing features are unavailable | `tests/conversation-state.test.ts`, `tests/upstream.test.ts` | Include |
| ASCII-safe canonical turn metadata with reserved-field protection and size bounds | current Codex `to_ascii_json_string`; security audit | Unicode or oversized client metadata breaks HTTP headers or overrides routing identity | `tests/conversation-state.test.ts`, `tests/request.test.ts` | Include |
| Reasoning summaries map to Chat `reasoning_content` | Cursor Codex harness; current Codex SSE mapper | Agent preambles disappear | `tests/response.test.ts` | Include |
| Preserve official `namespace`, client/server `tool_search`, and `web_search` tool types | current Codex tool specs; CLIProxyAPI built-in tests | Built-in tools silently disappear or Cursor executes a server-side search | `tests/request.test.ts`, `tests/response.test.ts`, `scripts/live-e2e.ts` | Include; execute client search only; reject unknown types explicitly |
| Preserve cache breakpoint/options and legacy retention by model family | OpenAI prompt-caching guide | Explicit cache policy or retention silently disappears | `tests/request.test.ts`, `tests/fixtures.test.ts`, `tests/upstream.test.ts`, `scripts/live-e2e.ts` | Include; adaptively retry only rejected implicit options while retaining `prompt_cache_key`; never strip explicit controls |
| Map cache-read, cache-write, and reasoning token details | current Codex SSE usage parser; CLIProxyAPI usage mapping | Cache effectiveness and reasoning cost are invisible | `tests/response.test.ts` | Include |
| Use selected-model reasoning (including future named levels), summary support, verbosity, modality/image-detail, search, priority, parallel-tool, and Responses Lite metadata | current Codex model metadata and image-detail normalizer | Behavior drifts, media is discarded, or unsupported controls reach upstream | `tests/models.test.ts`, `tests/request.test.ts`, `tests/fixtures.test.ts`, `scripts/live-e2e.ts` | Include |
| Preserve structured text/image/audio/encrypted function and custom-tool outputs | current Codex `FunctionCallOutputPayload` and MCP content conversion | Screenshots and other multimodal tool context disappear through the Chat bridge | `tests/request.test.ts`, `scripts/live-e2e.ts` | Include; normalize unsupported original image detail to the current high/default behavior |
| Missing `output_item.added` fallback | Ungate; CLIProxyAPI | Tool call silently lost | `tests/response.test.ts` | Include |
| Late tool name/call ID | Ungate stream mapper | Invalid empty-name tool chunks | `tests/response.test.ts` | Include |
| Interleaved function/custom calls | Cross-project defects | Parallel calls corrupt each other | `tests/response.test.ts` | Include with request-local map |
| Text `.done` and completed-output fallback | Ungate; CLIProxyAPI | Empty response despite valid output | `tests/response.test.ts` | Include |
| Terminal text/refusal de-duplication by content index | live endpoint audit; current Responses event shape | Cursor receives repeated text or hidden refusals | `tests/response.test.ts`, `scripts/live-e2e.ts` | Include |
| Explicit terminal event required | CLIProxyAPI executor/tests | Truncated stream reported as success | `tests/response.test.ts`, `tests/server.test.ts` | Include |
| SSE CRLF/fragmentation/multiline support | Ungate/CLIProxyAPI issue corpus | Random stream parse loss | `tests/sse.test.ts` | Include |
| Abort upstream immediately on Chat disconnect or parser failure | Fetch/ReadableStream cancellation contract | Orphan requests continue consuming quota and memory | `tests/server.test.ts`, `tests/sse.test.ts` | Include |
| Coalesced refresh and one 401 retry | codex-cursor; CLIProxyAPI conductor | Refresh storms | `tests/auth.test.ts`, `tests/upstream.test.ts` | Include |
| Reuse token refreshed by another process | CLIProxyAPI conductor | Concurrent Codex CLI refresh overwritten | `tests/auth.test.ts` | Include |
| Keychain bearer secret | Security requirement | Public subscription proxy | `tests/security.test.ts` | Include |
| `--config /dev/null` quick tunnel | Ungate tunnel manager | Existing Cloudflare ingress applied accidentally | `tests/tunnel.test.ts` | Include |
| Wait for tunnel registration, public health, and unauthenticated-route rejection before ready | Cloudflare quick-tunnel lifecycle; live DNS propagation audit | Cursor receives a printed but unresolved or misrouted URL | `tests/tunnel.test.ts`, compiled tunnel E2E | Include; retry a bounded number of ephemeral hostnames, then fail closed |
| Cursor DB watch, debounce, poll, internal toggle | Ungate key fix | Cursor periodically disables API key | helper integration gate | Include |
| Multi-window leader election | Ungate runtime state | Windows fight or toggle twice | `tests/extension-state.test.ts` | Include |
| Ownership-checked process/helper locks, stale quarantine, and private atomic runtime writes | local reliability/security audit | Concurrent processes delete live locks or expose/tear runtime state | `tests/process-lock.test.ts`, `tests/extension-state.test.ts`, `tests/security.test.ts` | Include |
| UI-host `onStartupFinished` activation | Ungate extension | Eager wildcard activation or remote extension-host mismatch | packaged extension inspection | Include |
| Ungate management/settings routes | Ungate server | Public control plane and key disclosure | `tests/server.test.ts` unknown-route case | Reject |
| CLIProxyAPI provider/account framework | CLIProxyAPI | Irrelevant complexity | N/A | Reject |
| CLIProxyAPI current custom response translator | CLIProxyAPI issue #4078 | Drops `ApplyPatch` | `tests/response.test.ts` | Reject; independent mapper |
| Static model list | Ungate; codex-cursor | Immediate model staleness | `tests/models.test.ts` | Reject; use Codex cache, including reasoning capabilities |
| `context_management` injection | conflicting unmerged PR; current Codex source and live endpoint | Current backend rejects unsupported field | `tests/request.test.ts` allowlist, `scripts/live-e2e.ts` | Reject |
| Forced priority tier | codex-cursor | Unrequested fast-tier behavior | `tests/request.test.ts` | Reject; map only explicit priority/`-extra` |
