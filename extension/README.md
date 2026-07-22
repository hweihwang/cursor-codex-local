# Cursor Codex Local Helper

This private companion extension performs one task: while the local proxy is healthy and custom API mode is selected, it restores Cursor's OpenAI API Key toggle when Cursor disables it.

The proxy, OAuth handling, bearer key, and Cloudflare tunnel remain in the separate `cursor-codex-local` process. This extension never reads the proxy key or Codex credentials.
