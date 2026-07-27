# Security policy

## Supported versions

Security fixes are provided for the latest tagged release on `main`. Older versions are unsupported unless a release note says otherwise.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository:

https://github.com/hweihwang/cursor-codex-local/security/advisories/new

Do not open a public issue for a suspected vulnerability. Do not include OAuth tokens, API keys, `~/.codex/auth.json`, Keychain contents, tunnel URLs, request or response content, Cursor databases, or unredacted logs in any report.

Include the affected version or commit, macOS and Cursor versions, reproduction steps, impact, and any proposed mitigation. You should receive an acknowledgement within seven days. Release timing depends on severity and whether an upstream private interface must change.

## Scope

The most sensitive boundaries are the public Cloudflare endpoint, bearer authentication, Codex OAuth refresh handling, ClinePass Keychain reads, Cursor's private state database, release artifacts, and request/response size limits. Reports about provider-wide services without a project-specific defect should be sent to that provider instead.
