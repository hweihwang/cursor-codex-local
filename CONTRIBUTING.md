# Contributing

## Development

Use macOS and the exact Bun version declared in `package.json`.

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run build
```

Keep changes focused, add a regression test for non-trivial behavior, and preserve the authenticated loopback-only boundary. Do not add telemetry, plaintext credential storage, automatic mutation of Cursor's base URL/API key, or unauthenticated inference.

Live Codex and disposable-Keychain checks are opt-in:

```bash
bun run test:live
bun run test:keychain
```

Never put credentials, prompt content, tunnel URLs, Cursor databases, or local auth files in commits, test fixtures, issues, or pull requests. Report security defects according to `SECURITY.md`.

## Pull requests

Describe the behavior changed, the failure prevented, and the verification performed. Update `docs/behavior-ledger.md` when changing an undocumented upstream compatibility decision.

Contributions are accepted under the repository's MIT license.
