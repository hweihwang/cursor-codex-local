# Cursor Codex Local Helper

Silent macOS helper bundled with `cursor-codex-local`.

It validates the bridge heartbeat and build identity, watches Cursor's private state, and keeps custom API mode enabled only while the matching bridge endpoint is ready. Multi-window leader election prevents duplicate toggles; polling remains as the watcher fallback.

The helper has no status bar, commands, settings, popups, credentials, or management routes. The daemon owns endpoint, key, alias, default-route, and Max Mode synchronization. If Cursor does not activate the helper, the daemon's guarded fallback performs the same reconciliation.

The Cursor database contract is undocumented and version-sensitive.
