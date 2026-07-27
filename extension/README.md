# Cursor Codex Local Helper

This private companion extension performs one task: while the local proxy is healthy and custom API mode is selected, it restores Cursor's OpenAI API Key toggle when Cursor disables it.

It is bundled only by a local source build of the independent `cursor-codex-local` project. It is not published to an extension marketplace and is not affiliated with or endorsed by Cursor, OpenAI, or Microsoft.

It supports only the macOS desktop build of Cursor. On another platform or a non-Cursor VS Code host it remains inactive and does not register commands or display a status item.

The proxy, OAuth handling, bearer key, and Cloudflare tunnel remain in the separate `cursor-codex-local` process. This extension never reads the proxy key or Codex credentials. Its status tooltip shows the latest fresh primary Codex quota snapshot plus one concise content-free response summary (transport, latency, cache/reasoning usage, and tool counts) from the proxy runtime file.

It also verifies that Cursor's OpenAI Base URL matches the running proxy before enabling the API-key toggle. On a mismatch it disables custom API mode, and the status bar shows **Codex URL Stale**; click it to copy the current URL and open Cursor settings. Cursor does not expose a supported extension API for mutating that private setting. A Cloudflare named tunnel avoids URL changes.

The helper never changes the base URL or reads the API key. Uninstall it through `cursor-codex-local uninstall` so Cursor built-in mode is restored and project-owned state is removed.

Multiple Cursor windows coordinate through private atomic state and a cross-process repair lock. The lock covers the final database reread, toggle, and persistence check, so simultaneous first ticks cannot double-toggle the setting. Cursor's SQLite state is opened read-only.
