import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ProviderConfigStore } from "../src/provider-config.ts";
import { readSecretLine, readSecretStdin, runProviderCommand } from "../src/provider-cli.ts";
import { ProviderControls, type CredentialStore, type RestartOutcome } from "../src/provider-controls.ts";
import type { RuntimeState } from "../src/types.ts";

const temporaryPaths: string[] = [];

afterEach(async () => {
  process.exitCode = 0;
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

class Credentials implements CredentialStore {
  readonly values = new Map<string, string>();

  async get(providerId: string, credentialId: string) {
    return this.values.get(`${providerId}:${credentialId}`) ?? null;
  }

  async set(providerId: string, credentialId: string, secret: string) {
    this.values.set(`${providerId}:${credentialId}`, secret);
  }

  async delete(providerId: string, credentialId: string) {
    return this.values.delete(`${providerId}:${credentialId}`);
  }
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), "ccl-cli-"));
  temporaryPaths.push(root);
  let restarts = 0;
  let restartOutcome: RestartOutcome = "restarted";
  let runtime: RuntimeState | null = null;
  const credentials = new Credentials();
  const providerTests: Array<{ url: string; authorization: string | null }> = [];
  const controls = new ProviderControls({
    store: new ProviderConfigStore(join(root, "config.json")),
    credentialStore: credentials,
    migration: { codexAvailable: async () => false },
    restart: async () => { restarts += 1; return restartOutcome; },
    readRuntime: async () => runtime,
    lockPath: join(root, "lock"),
    validateCodexProvider: async (provider) => provider.models.length,
    fetchImpl: (async (input, init) => {
      providerTests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
      return Response.json({ data: [{ id: "one" }, { id: "two" }] });
    }) as typeof fetch,
  });
  return {
    controls,
    credentials,
    providerTests,
    restarts: () => restarts,
    setRestartOutcome: (value: RestartOutcome) => { restartOutcome = value; },
    setRuntime: (value: RuntimeState | null) => { runtime = value; },
  };
}

async function capture(action: () => Promise<void>): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let output = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    await action();
    return output;
  } finally {
    process.stdout.write = original;
  }
}

describe("provider CLI", () => {
  test("runs every provider, credential, model, and default command through shared controls", async () => {
    const setup = await harness();
    const command = (args: string[], secret?: string) => capture(() => runProviderCommand(
      args,
      setup.controls,
      secret === undefined ? {} : { readSecret: async () => secret },
    ));

    expect(await command([
      "provider", "add", "--type", "codex_subscription", "--name", "Codex", "--codex-home", "/tmp/codex",
      "--alias", "codex-one", "--upstream-model", "gpt-one", "--reasoning-effort", "max",
    ])).toContain("Added provider Codex");
    let config = await setup.controls.config();
    const codexId = config.providers[0]!.id;
    expect(await command(["provider", "edit", codexId, "--name", "Codex Edited", "--native-web-search"]))
      .toContain("Updated provider Codex Edited");
    const codexTest = JSON.parse(await command(["provider", "test", codexId, "--json"])) as { ok: boolean; discoveredModels: number };
    expect(codexTest).toMatchObject({ ok: true, discoveredModels: 1 });

    expect(await command([
      "model", "add", codexId, "--alias", "codex-two", "--upstream-model", "gpt-two",
    ])).toContain("Added model codex-two");
    expect(await command(["default", "set", "codex-two"])).toContain("Default model set to codex-two");
    expect(await command(["model", "remove", "codex-one"])).toContain("Removed model codex-one");

    expect(await command([
      "provider", "add", "--type", "openai_responses", "--name", "Responses",
      "--base-url", "https://responses.example/v1", "--credential-label", "Primary",
      "--alias", "responses-one", "--upstream-model", "gpt-responses",
    ], "responses-primary-secret")).toContain("Added provider Responses");
    config = await setup.controls.config();
    const responses = config.providers.find((provider) => provider.name === "Responses")!;
    expect(await command(["provider", "edit", responses.id, "--base-url", "https://responses-two.example/v1"]))
      .toContain("Updated provider Responses");
    const stored = await command(["credential", "set", "Responses", "--label", "Secondary"], "responses-secondary-secret");
    const secondaryId = stored.match(/Stored credential ([0-9a-f-]+)\./)?.[1];
    expect(secondaryId).toBeTruthy();
    expect(await command(["credential", "set", "Responses", secondaryId!, "--label", "Replaced"], "responses-replaced-secret"))
      .toContain(`Stored credential ${secondaryId}`);
    expect(await command(["credential", "remove", "Responses", secondaryId!])).toContain("Removed credential");
    expect(await command([
      "model", "add", "Responses", "--alias", "responses-two", "--upstream-model", "gpt-two",
      "--context-window", "1000000", "--max-output", "64000", "--capability-source", "live_probe",
      "--verified-at", "2026-08-03", "--cursor-max-mode",
    ]))
      .toContain("Added model responses-two");
    expect(await command(["model", "edit", "responses-two", "--no-cursor-max-mode"]))
      .toContain("Updated model responses-two");
    const responsesTwo = (await setup.controls.config()).providers
      .flatMap((provider) => provider.models).find((model) => model.alias === "responses-two");
    expect(responsesTwo).toMatchObject({
      capabilities: { contextWindowTokens: 1_000_000, maxOutputTokens: 64_000, source: "live_probe", verifiedAt: "2026-08-03" },
      cursorMaxMode: false,
    });
    expect(await command(["model", "remove", "responses-two"])).toContain("Removed model responses-two");
    const responsesTest = JSON.parse(await command(["provider", "test", "Responses", "--json"])) as { ok: boolean; discoveredModels: number };
    expect(responsesTest).toMatchObject({ ok: true, discoveredModels: 2 });
    expect(setup.providerTests.at(-1)).toEqual({
      url: "https://responses-two.example/v1/models",
      authorization: "Bearer responses-primary-secret",
    });

    expect(await command([
      "provider", "add", "--type", "openai_chat_completions", "--name", "Chat",
      "--base-url", "https://chat.example/v1", "--credential-label", "Primary",
      "--alias", "chat-one", "--upstream-model", "vendor-chat", "--chat-compatibility", "kimi_preserved_thinking",
    ], "chat-secret")).toContain("Added provider Chat");
    expect(await command([
      "model", "add", "Chat", "--alias", "chat-two", "--upstream-model", "vendor-chat-two",
      "--chat-compatibility", "kimi_preserved_thinking",
    ])).toContain("Added model chat-two");
    expect(await command(["model", "remove", "chat-two"])).toContain("Removed model chat-two");

    const listed = JSON.parse(await command(["provider", "list", "--json"])) as { providers: Array<{ name: string }> };
    expect(listed.providers.map((provider) => provider.name)).toEqual(["Codex Edited", "Responses", "Chat"]);
    config = await setup.controls.config();
    const chatId = config.providers.find((provider) => provider.name === "Chat")!.id;
    expect(await command(["provider", "remove", chatId])).toContain("Removed provider");
    expect(await command(["provider", "remove", "Responses"])).toContain("Removed provider");
    expect(await command(["provider", "remove", codexId])).toContain("Removed provider");

    config = await setup.controls.config();
    expect(config).toMatchObject({ defaultModel: null, providers: [] });
    expect(setup.credentials.values.size).toBe(0);
    expect(setup.restarts()).toBe(19);
  });

  test("rejects credentials in argv and invalid usage before mutation", async () => {
    const setup = await harness();
    const invalid: Array<{ args: string[]; message: string }> = [
      { args: [], message: "unknown control command" },
      { args: ["unknown"], message: "unknown control command" },
      { args: ["provider"], message: "provider add|list|edit|remove|test" },
      { args: ["provider", "list", "extra"], message: "usage:" },
      { args: ["provider", "list", "--json", "--json"], message: "duplicate option" },
      { args: ["provider", "remove"], message: "usage:" },
      { args: ["provider", "test", "one", "two"], message: "usage:" },
      { args: ["provider", "edit", "one", "--native-web-search", "--no-native-web-search"], message: "flags conflict" },
      { args: ["credential", "set", "provider", "--secret", "leak"], message: "never command arguments" },
      { args: ["credential", "set"], message: "usage:" },
      { args: ["credential", "remove", "provider"], message: "usage:" },
      { args: ["model", "add"], message: "usage:" },
      { args: ["model", "edit", "one", "--cursor-max-mode", "--no-cursor-max-mode"], message: "flags conflict" },
      { args: ["model", "edit", "one", "--clear-capabilities", "--verified-at", "2026-08-03"], message: "conflicts" },
      { args: ["model", "edit", "one", "--capability-source", "live_probe"], message: "--context-window is required" },
      { args: ["model", "remove"], message: "usage:" },
      { args: ["default", "set"], message: "usage:" },
      { args: ["default", "other", "alias"], message: "usage:" },
      { args: ["status", "extra"], message: "usage:" },
      { args: ["status", "--yaml"], message: "unknown option" },
      {
        args: [
          "provider", "add", "--type", "codex_subscription", "--name", "Codex", "--codex-home", "/tmp/codex",
          "--alias", "codex", "--upstream-model", "gpt", "--base-url", "https://api.openai.com/v1",
        ],
        message: "not valid for Codex subscription providers",
      },
      {
        args: [
          "provider", "add", "--type", "openai_responses", "--name", "Responses",
          "--alias", "responses", "--upstream-model", "gpt", "--reasoning-effort", "max",
        ],
        message: "valid only for Codex subscription providers",
      },
      {
        args: [
          "provider", "add", "--type", "openai_responses", "--name", "Responses",
          "--alias", "responses", "--upstream-model", "gpt", "--chat-compatibility", "kimi_preserved_thinking",
        ],
        message: "valid only for Chat Completions providers",
      },
      {
        args: [
          "provider", "add", "--type", "openai_chat_completions", "--name", "Chat",
          "--alias", "chat", "--upstream-model", "gpt", "--chat-compatibility", "other",
        ],
        message: "must be kimi_preserved_thinking",
      },
      {
        args: [
          "provider", "add", "--type", "unsupported", "--name", "Other",
          "--alias", "other", "--upstream-model", "gpt",
        ],
        message: "--type must be",
      },
    ];
    for (const example of invalid) {
      await expect(runProviderCommand(example.args, setup.controls)).rejects.toThrow(example.message);
    }
    expect(setup.restarts()).toBe(0);
  });

  test("reports each restart outcome and active-request drain warning", async () => {
    const setup = await harness();
    const added = await capture(() => runProviderCommand([
      "provider", "add", "--type", "codex_subscription", "--name", "Codex", "--codex-home", "/tmp/codex",
      "--alias", "codex", "--upstream-model", "gpt",
    ], setup.controls));
    expect(added).toContain("The managed daemon restarted.");

    const config = await setup.controls.config();
    setup.setRuntime({
      schemaVersion: 1,
      buildId: "build",
      pid: 123,
      port: 3210,
      startedAt: Date.now() - 1_000,
      lastSeenAt: Date.now(),
      status: "ready",
      tunnelUrl: null,
      customApiMode: true,
      lastError: null,
      rateLimit: null,
      telemetry: {},
      inFlightRequests: 2,
      defaultModel: "codex",
      providers: [],
    } as unknown as RuntimeState);
    setup.setRestartOutcome("stopped");
    const edited = await capture(() => runProviderCommand(["provider", "edit", config.providers[0]!.id, "--name", "Codex Two"], setup.controls));
    expect(edited).toContain("A manual daemon was stopped; start it again.");
    expect(edited).toContain("2 requests were active");

    setup.setRestartOutcome("not-running");
    setup.setRuntime(null);
    const defaulted = await capture(() => runProviderCommand(["default", "set", "codex"], setup.controls));
    expect(defaulted).toContain("No daemon was running.");
  });

  test("emits stable safe status JSON", async () => {
    const setup = await harness();
    const status = JSON.parse(await capture(() => runProviderCommand(["status", "--json"], setup.controls)) as string) as Record<string, unknown>;
    expect(status.schemaVersion).toBe(1);
    expect(status.defaultModel).toBeNull();
    expect(status.providers).toEqual([]);
    expect(status.endToEndReady).toBeFalse();
    expect((status.cursor as any).synchronized).toBeFalse();
    expect(JSON.stringify(status)).not.toContain("credentialSecret");
  });

  test("reports Cursor synchronization as part of end-to-end readiness", async () => {
    const setup = await harness();
    await capture(() => runProviderCommand([
      "provider", "add", "--type", "codex_subscription", "--name", "Codex", "--codex-home", "/tmp/codex",
      "--alias", "codex", "--upstream-model", "gpt",
    ], setup.controls));
    const config = await setup.controls.config();
    setup.setRuntime({
      schemaVersion: 1,
      buildId: "build",
      pid: 123,
      port: 3210,
      startedAt: Date.now() - 1_000,
      lastSeenAt: Date.now(),
      status: "ready",
      tunnelUrl: "https://current.trycloudflare.com",
      customApiMode: true,
      lastError: null,
      rateLimit: null,
      telemetry: {},
      inFlightRequests: 0,
      defaultModel: "codex",
      providers: [{
        id: config.providers[0]!.id,
        name: "Codex",
        type: "codex_subscription",
        ready: true,
        reasonCode: null,
        reason: null,
        availableCredentials: null,
        totalCredentials: null,
        aliases: ["codex"],
      }],
    } as unknown as RuntimeState);
    const cursor = {
      available: true,
      synchronized: true,
      reason: null,
      expectedBaseUrl: "https://current.trycloudflare.com/v1",
      configuredBaseUrl: "https://current.trycloudflare.com/v1",
      useOpenAIKey: true,
      missingModels: [],
      defaultModel: "codex",
      defaultSelected: true,
      configuredMaxMode: false,
      expectedMaxMode: false,
    };
    const status = JSON.parse(await capture(() => runProviderCommand(
      ["status", "--json"],
      setup.controls,
      { inspectCursorConfiguration: async () => cursor },
    )) as string) as any;
    expect(status.endToEndReady).toBeTrue();
    expect(status.cursor).toEqual(cursor);
  });

  test("does not present stale or config-mismatched provider runtime as current", async () => {
    const setup = await harness();
    await capture(() => runProviderCommand([
      "provider", "add", "--type", "codex_subscription", "--name", "Codex", "--codex-home", "/tmp/codex",
      "--alias", "codex", "--upstream-model", "gpt",
    ], setup.controls));
    const config = await setup.controls.config();
    const summary = {
      id: config.providers[0]!.id,
      name: "Codex",
      type: "codex_subscription" as const,
      ready: true,
      reasonCode: null,
      reason: null,
      availableCredentials: null,
      totalCredentials: null,
      aliases: ["codex"],
    };
    const runtime = {
      schemaVersion: 1,
      buildId: "build",
      pid: 123,
      port: 3210,
      startedAt: Date.now() - 1_000,
      lastSeenAt: Date.now(),
      status: "ready",
      tunnelUrl: null,
      customApiMode: true,
      lastError: null,
      rateLimit: null,
      telemetry: {},
      defaultModel: "codex",
      providers: [summary],
    } as unknown as RuntimeState;

    setup.setRuntime({ ...runtime, lastSeenAt: Date.now() - 60_000 });
    const stale = JSON.parse(await capture(() => runProviderCommand(["status", "--json"], setup.controls)) as string) as any;
    expect(stale.daemon).toBeNull();
    expect(stale.providers[0]).toMatchObject({ ready: false, reasonCode: "daemon_unavailable" });

    setup.setRuntime({ ...runtime, providers: [{ ...summary, aliases: ["old"] }] });
    const mismatch = JSON.parse(await capture(() => runProviderCommand(["status", "--json"], setup.controls)) as string) as any;
    expect(mismatch.daemon.status).toBe("ready");
    expect(mismatch.providers[0]).toMatchObject({ ready: false, reasonCode: "daemon_config_mismatch", aliases: ["codex"] });
  });

  test("accumulates hidden TTY credentials until a newline across chunks", async () => {
    const input = new PassThrough();
    const secret = readSecretLine(input as unknown as NodeJS.ReadStream);
    input.write("sk-projected-");
    input.write("part-two");
    input.write("\nignored");
    expect(await secret).toBe("sk-projected-part-two");
  });

  test("reads a bounded credential from non-interactive stdin chunks", async () => {
    const input = new PassThrough();
    const secret = readSecretStdin(input);
    input.write("sk-stdin-");
    input.end("secret\n");
    expect(await secret).toBe("sk-stdin-secret");

    const oversized = new PassThrough();
    const rejected = readSecretStdin(oversized);
    oversized.end("x".repeat(64 * 1024 + 1));
    await expect(rejected).rejects.toThrow("too large");
  });
});
