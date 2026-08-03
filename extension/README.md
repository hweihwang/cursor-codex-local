# Cursor Codex Local Helper

When activated by Cursor's desktop extension host, this macOS helper keeps custom OpenAI API mode aligned with the separately installed `cursor-codex-local` provider bridge. Cursor 3.14.7's standalone Agents window installed and listed the VSIX but did not emit a helper heartbeat in the verified run; the daemon's tested helper-absent reconciliation therefore remains required.

The helper:

- validates the private runtime heartbeat and matching proxy/helper build identity;
- enables custom API mode only when at least one configured provider is ready and Cursor's stored base URL matches the current endpoint;
- disables custom mode when runtime is missing, stale, `error`, or `draining`, including transitions to zero ready providers;
- recovers automatically after the matching endpoint becomes ready again;
- shows provider-attributed, content-free readiness, quota, transport, cache, reasoning, and tool telemetry;
- coordinates multiple Cursor windows through leader election and private cross-process state.

The extension never changes Cursor's base URL or API key, stores provider credentials, logs prompts, or exposes management routes. The local daemon owns guarded endpoint/alias/default synchronization: after startup or endpoint/provider recovery, it waits for zero active bridge requests, safely restarts Cursor, updates only the targeted private application-state fields, and reopens Cursor. The loopback admin app exposes the same manual repair and built-ins controls. Cursor has no supported extension API for this setting, so the guarded integration remains version-sensitive.

Commands:

- **Cursor Codex Local: Toggle Custom API Mode**
- **Cursor Codex Local: Copy OpenAI Base URL**
- **Cursor Codex Local: Repair OpenAI Base URL**

The extension is bundled and installed transactionally by the root project. See the root `README.md` for provider setup, security, data handling, and source-build instructions.
