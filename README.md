# cursor-codex-local

Use Codex subscriptions, OpenAI Responses APIs, and OpenAI-compatible Chat Completions providers in Cursor Agent through one local bridge.

```text
Cursor Agent → cursor-codex-local → selected provider
```

Each model alias maps to exactly one provider and upstream model. Unknown or unready aliases fail closed; requests never jump to another provider.

## Start

Requires macOS 13+, Cursor, Bun 1.3.14, and `cloudflared`.

```bash
bun run start
```

This builds, installs, activates, and opens the local app. On a first install, the **Add provider** dialog opens automatically.

Cursor stores its proxy key in a private format the bridge cannot safely write. **Overview** carries the one-time steps: copy the proxy key, paste it into Cursor's OpenAI API key field once, then sync Cursor. The step list disappears once requests flow and Cursor matches the bridge. Endpoint, model, default-route, and Max Mode synchronization are automatic.

**Overview** names the affected layer and its impact when recovery is in progress. The bridge retries public-connection failures automatically; **Restart bridge** forces a fresh attempt, and **Repair Cursor** is offered only when a verified endpoint can be safely applied.

## What stays configurable

- Provider type, endpoint, credentials, and model aliases
- Provider-local credential pools and failover
- Default route, fixed reasoning effort, Chat compatibility, and native web search
- Declared context/output limits and Cursor Max Mode
- Tunnel mode, port, and verbose runtime logs

The browser app has three sections: **Overview** for setup and layer health, **Providers** for routes and credential pools, and **Bridge** for request activity, counters, and proxy-key management. Less-used model controls stay under **Advanced**. Equivalent CLI controls remain available:

```text
cursor-codex-local provider add|list|edit|remove|test
cursor-codex-local credential set|remove
cursor-codex-local model add|edit|remove
cursor-codex-local default set <alias>
cursor-codex-local status | models | app
cursor-codex-local key copy|rotate|revoke
cursor-codex-local uninstall
```

## Security and data

- Proxy and provider keys live in macOS Keychain.
- Prompt, response, attachment, tool-argument, and credential content is never persisted.
- Private runtime telemetry contains only bounded structural diagnostics and usage totals.
- `/health` is public; inference requires the Keychain-backed bearer token.
- Management runs only in a transient loopback app, never on the tunnel.

Detailed behavior and threat-model decisions: [`docs/behavior-ledger.md`](docs/behavior-ledger.md).

## Verify

```bash
bun run check              # tests, typecheck, build
bun run test:macos-e2e     # local macOS lifecycle and Keychain E2E
bun run test:live          # opt-in; uses real providers and may consume quota
```

Independent and unofficial; not affiliated with Cursor, OpenAI, Cloudflare, Cline, or Moonshot.
