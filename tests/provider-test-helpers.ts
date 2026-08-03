import type { CodexAuth } from "../src/auth/codex-auth.ts";
import { ClinePassClient } from "../src/clinepass.ts";
import { ConversationStateStore } from "../src/conversation-state.ts";
import { Logger } from "../src/log.ts";
import type { PublishedModel } from "../src/models.ts";
import { parseProvidersConfig } from "../src/provider-config.ts";
import { ProviderRegistry } from "../src/provider-registry.ts";
import type { ServerDependencies } from "../src/server.ts";
import type { UpstreamTransport } from "../src/upstream.ts";

export const TEST_CODEX_MODEL: PublishedModel = {
  slug: "gpt-5.6-sol",
  publicId: "ccl-gpt-5.6-sol",
  displayName: "GPT",
  defaultReasoningEffort: "low",
  supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  useResponsesLite: false,
  supportsParallelToolCalls: true,
  supportsPriority: true,
  supportsWebSearch: true,
  inputModalities: ["text", "image"],
  supportsImageDetailOriginal: true,
  supportsReasoningSummary: true,
  supportVerbosity: true,
  defaultVerbosity: "low",
};

export interface CodexTestServerDependencies extends ServerDependencies {
  testModels: PublishedModel[];
  testTransport: UpstreamTransport;
}

export async function codexTestServerDependencies(
  responseFactory: () => Response,
  options: { state?: ConversationStateStore; nativeWebSearch?: boolean } = {},
): Promise<CodexTestServerDependencies> {
  const models = [structuredClone(TEST_CODEX_MODEL)];
  let dependencies!: CodexTestServerDependencies;
  const registry = await ProviderRegistry.create(parseProvidersConfig({
    schemaVersion: 1,
    defaultModel: "ccl-gpt-5.6-sol-max",
    providers: [{
      id: "00000000-0000-4000-8000-000000000001",
      name: "Test Codex",
      type: "codex_subscription",
      codexHome: "/unused-test-codex",
      experimental: { nativeWebSearch: options.nativeWebSearch ?? true },
      models: [{ alias: "ccl-gpt-5.6-sol-max", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
    }],
  }), {
    createCodexAuth: () => ({
      snapshot: async () => ({ accessToken: "test-token", accountId: "test-account", expiresAt: null }),
    }) as CodexAuth,
    loadCodexModels: async () => models,
    createCodexUpstream: () => ({ start: (request) => dependencies.testTransport.start(request) }),
    ...(options.state ? { createConversationState: () => options.state! } : {}),
  });
  dependencies = {
    config: {
      host: "127.0.0.1",
      port: 0,
      tunnel: false,
      defaultModel: "ccl-gpt-5.6-sol-max",
      defaultReasoningEffort: "max",
      nativeWebSearch: true,
      verbose: false,
    },
    buildId: "test-build",
    proxyKey: "secret",
    installationId: "11111111-1111-4111-8111-111111111111",
    instanceNonce: "test-instance",
    registry,
    logger: new Logger(false),
    testModels: models,
    testTransport: { start: async () => responseFactory() },
  };
  return dependencies;
}

export async function clineTestServerDependencies(
  client: ClinePassClient | null,
  includeCodex = true,
  options: { contextWindowTokens?: number; cursorMaxMode?: boolean } = {},
): Promise<ServerDependencies> {
  const chatProviderId = "00000000-0000-4000-8000-000000000002";
  const providers: unknown[] = [];
  if (includeCodex) {
    providers.push({
      id: "00000000-0000-4000-8000-000000000001",
      name: "Test Codex",
      type: "codex_subscription",
      codexHome: "/unused-test-codex",
      experimental: { nativeWebSearch: true },
      models: [{ alias: "ccl-gpt-5.6-sol-max", upstreamModel: "gpt-5.6-sol", reasoningEffort: "max" }],
    });
  }
  if (client) {
    providers.push({
      id: chatProviderId,
      name: "Test ClinePass",
      type: "openai_chat_completions",
      baseUrl: "https://api.cline.bot/api/v1",
      credentials: [{ id: "00000000-0000-4000-8000-000000000012", label: "Test", source: "project_keychain" }],
      models: [{
        alias: "ccl-kimi-k3",
        upstreamModel: "cline-pass/kimi-k3",
        chatCompatibility: "kimi_preserved_thinking",
        ...(options.contextWindowTokens === undefined ? {} : {
          capabilities: { contextWindowTokens: options.contextWindowTokens, source: "live_probe", verifiedAt: "2026-08-03" },
        }),
        ...(options.cursorMaxMode === undefined ? {} : { cursorMaxMode: options.cursorMaxMode }),
      }],
    });
  }
  const defaultModel = includeCodex ? "ccl-gpt-5.6-sol-max" : client ? "ccl-kimi-k3" : null;
  const registry = await ProviderRegistry.create(parseProvidersConfig({ schemaVersion: 1, defaultModel, providers }), {
    createCodexAuth: () => ({
      snapshot: async () => ({ accessToken: "test-token", accountId: "test-account", expiresAt: null }),
    }) as CodexAuth,
    loadCodexModels: async () => [structuredClone(TEST_CODEX_MODEL)],
    createCodexUpstream: () => ({ start: async () => { throw new Error("Codex upstream must not handle Chat models"); } }),
    readProjectCredential: async (providerId) => providerId === chatProviderId ? "chat-key" : null,
    createChatClient: () => client!,
  });
  return {
    config: {
      host: "127.0.0.1",
      port: 0,
      tunnel: false,
      defaultModel: defaultModel ?? "",
      defaultReasoningEffort: "max",
      nativeWebSearch: true,
      verbose: false,
    },
    buildId: "test-build",
    proxyKey: "secret",
    installationId: "11111111-1111-4111-8111-111111111111",
    instanceNonce: "test-instance",
    registry,
    logger: new Logger(false),
  };
}
