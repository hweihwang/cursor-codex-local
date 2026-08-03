import { join } from "node:path";
import { ApiCredentialPool, type ApiCredential } from "./api-credential-pool.ts";
import { CodexAuth } from "./auth/codex-auth.ts";
import {
  ClinePassClient,
  ClinePassPool,
  clinePassKeychainServices,
  type ClinePassModel,
} from "./clinepass.ts";
import { ConversationStateStore } from "./conversation-state.ts";
import { AppError } from "./errors.ts";
import { loadModels, type PublishedModel } from "./models.ts";
import { OpenAIResponsesUpstream } from "./openai-responses.ts";
import type {
  ApiCredentialConfig,
  ChatCompatibility,
  ModelCapabilities,
  ProviderConfig,
  ProvidersConfig,
  ProviderType,
} from "./provider-config.ts";
import { ProviderCredentialStore, ProxyKeyStore } from "./security/keychain.ts";
import type { JsonObject, ProviderRuntimeSummary } from "./types.ts";
import { CodexUpstream, type UpstreamTransport } from "./upstream.ts";

export interface ProviderModelBinding {
  alias: string;
  upstreamModel: string;
  providerId: string;
  providerName: string;
  providerType: ProviderType;
  fixedReasoningEffort: string | null;
  chatCompatibility: ChatCompatibility | null;
  capabilities: ModelCapabilities | null;
  cursorMaxMode: boolean;
  codexModel: PublishedModel | null;
  hiddenAliases: string[];
}

export interface ResolvedProviderModel extends ProviderModelBinding {
  priority: boolean;
  runtime: ProviderRuntime;
}

export interface ProviderRuntime {
  readonly config: ProviderConfig;
  readonly state: ConversationStateStore;
  readonly codexUpstream: UpstreamTransport | null;
  readonly responsesUpstream: OpenAIResponsesUpstream | null;
  readonly chatClient: ClinePassClient | null;
  readiness(): { ready: boolean; reasonCode: string | null; reason: string | null; available: number | null; total: number | null };
  refreshReadiness(): Promise<void>;
  observeFailure(error: unknown): void;
  close(): void;
}

export interface ProviderRegistryOptions {
  readProjectCredential?: (providerId: string, credentialId: string) => Promise<string | null>;
  readLegacyClinePassCredential?: (slot: number) => Promise<string | null>;
  loadCodexModels?: (path: string) => Promise<PublishedModel[]>;
  createCodexAuth?: (path: string) => CodexAuth;
  createCodexUpstream?: (auth: CodexAuth) => UpstreamTransport;
  createResponsesUpstream?: (baseUrl: string, pool: ApiCredentialPool) => OpenAIResponsesUpstream;
  createChatClient?: (baseUrl: string, pool: ClinePassPool) => ClinePassClient;
  createConversationState?: (provider: ProviderConfig) => ConversationStateStore;
  onWarning?: (message: string) => void;
}

export class ProviderRegistry {
  private readonly publicBindings = new Map<string, ProviderModelBinding>();
  private readonly acceptedBindings = new Map<string, ProviderModelBinding>();
  private readonly runtimes = new Map<string, ProviderRuntime>();

  constructor(readonly config: ProvidersConfig) {}

  static async create(config: ProvidersConfig, options: ProviderRegistryOptions = {}): Promise<ProviderRegistry> {
    const registry = new ProviderRegistry(config);
    const projectStore = new ProviderCredentialStore();
    const readProject = options.readProjectCredential
      ?? ((providerId: string, credentialId: string) => projectStore.get(providerId, credentialId));
    const readLegacy = options.readLegacyClinePassCredential
      ?? ((slot: number) => new ProxyKeyStore({ service: clinePassKeychainServices()[slot - 1]! }).get());
    for (const provider of config.providers) {
      const built = await buildRuntime(provider, {
        ...options,
        readProjectCredential: readProject,
        readLegacyClinePassCredential: readLegacy,
      });
      registry.runtimes.set(provider.id, built.runtime);
      for (const binding of built.bindings) registry.addBinding(binding);
    }
    return registry;
  }

  resolve(value: unknown): ResolvedProviderModel {
    let requested: string;
    if (value === undefined) {
      if (this.config.defaultModel === null) {
        throw new AppError("No default model is configured", 400, "invalid_request_error", "model_not_found");
      }
      requested = this.config.defaultModel;
    } else if (typeof value === "string" && value.trim()) {
      requested = value;
    } else {
      throw new AppError("model must be a non-empty configured alias", 400, "invalid_request_error", "model_not_found");
    }
    let priority = false;
    let binding = this.acceptedBindings.get(requested);
    if (!binding && requested.endsWith("-extra")) {
      const base = requested.slice(0, -6);
      const candidate = this.acceptedBindings.get(base);
      if (candidate?.providerType === "codex_subscription" && candidate.codexModel?.supportsPriority) {
        binding = candidate;
        priority = true;
      } else if (candidate) {
        throw new AppError(`priority service tier is not supported by ${candidate.alias}`, 400, "invalid_request_error");
      }
    }
    if (!binding) {
      throw new AppError(`Model name is not valid: "${requested}"`, 400, "invalid_request_error", "model_not_found");
    }
    const runtime = this.runtimes.get(binding.providerId)!;
    const readiness = runtime.readiness();
    if (!readiness.ready) {
      throw new AppError(
        `Provider ${binding.providerName} is unavailable: ${readiness.reason ?? "not ready"}`,
        503,
        "provider_unavailable",
        "provider_unavailable",
      );
    }
    return { ...binding, hiddenAliases: [...binding.hiddenAliases], priority, runtime };
  }

  modelsResponse(): JsonObject {
    const created = Math.floor(Date.now() / 1000);
    return {
      object: "list",
      data: [...this.publicBindings.values()].filter((binding) => {
        return this.runtimes.get(binding.providerId)?.readiness().ready === true;
      }).map((binding) => ({
        id: binding.alias,
        object: "model",
        created,
        owned_by: binding.providerType,
        name: `${binding.alias} (${binding.providerName})`,
        ...(binding.capabilities ? {
          context_window: binding.capabilities.contextWindowTokens,
          ...(binding.capabilities.maxOutputTokens === undefined
            ? {}
            : { max_output_tokens: binding.capabilities.maxOutputTokens }),
        } : {}),
      })),
    };
  }

  summaries(): ProviderRuntimeSummary[] {
    return this.config.providers.map((provider) => {
      const runtime = this.runtimes.get(provider.id)!;
      const readiness = runtime.readiness();
      return {
        id: provider.id,
        name: provider.name,
        type: provider.type,
        ready: readiness.ready,
        reasonCode: readiness.reasonCode,
        reason: readiness.reason,
        availableCredentials: readiness.available,
        totalCredentials: readiness.total,
        aliases: provider.models.map((model) => model.alias),
      };
    });
  }

  readyCount(): number {
    return this.summaries().filter((provider) => provider.ready).length;
  }

  async refreshReadiness(): Promise<ProviderRuntimeSummary[]> {
    await Promise.all([...this.runtimes.values()].map((runtime) => runtime.refreshReadiness()));
    for (const provider of this.config.providers) {
      const runtime = this.runtimes.get(provider.id);
      if (runtime instanceof CodexProviderRuntime) this.replaceBindings(provider.id, runtime.bindings());
    }
    return this.summaries();
  }

  close(): void {
    for (const runtime of this.runtimes.values()) runtime.close();
  }

  private addBinding(binding: ProviderModelBinding): void {
    this.publicBindings.set(binding.alias, binding);
    this.acceptedBindings.set(binding.alias, binding);
    for (const alias of binding.hiddenAliases) this.acceptedBindings.set(alias, binding);
  }

  private replaceBindings(providerId: string, bindings: ProviderModelBinding[]): void {
    const existing = [...this.publicBindings.values()].filter((binding) => binding.providerId === providerId);
    if (
      existing.length === bindings.length
      && bindings.every((binding) => existing.some((candidate) => candidate.alias === binding.alias))
    ) {
      for (const binding of bindings) Object.assign(existing.find((candidate) => candidate.alias === binding.alias)!, binding);
      return;
    }
    for (const [alias, binding] of this.publicBindings) {
      if (binding.providerId === providerId) this.publicBindings.delete(alias);
    }
    for (const [alias, binding] of this.acceptedBindings) {
      if (binding.providerId === providerId) this.acceptedBindings.delete(alias);
    }
    for (const binding of bindings) this.addBinding(binding);
  }
}

async function buildRuntime(
  provider: ProviderConfig,
  options: Required<Pick<ProviderRegistryOptions, "readProjectCredential" | "readLegacyClinePassCredential">> & ProviderRegistryOptions,
): Promise<{ runtime: ProviderRuntime; bindings: ProviderModelBinding[] }> {
  let state: ConversationStateStore;
  try {
    state = options.createConversationState?.(provider) ?? new ConversationStateStore();
  } catch (error) {
    warnInitializationFailure(provider, error, options.onWarning);
    return unready(provider, new ConversationStateStore(), errorMessage(error), configuredBindings(provider), "provider_initialization_failed", 0, configuredCredentialTotal(provider));
  }

  try {
    if (provider.type === "codex_subscription") {
      const runtime = new CodexProviderRuntime(provider, state, {
        auth: (options.createCodexAuth ?? ((path: string) => new CodexAuth({ path })))(join(provider.codexHome, "auth.json")),
        modelsPath: join(provider.codexHome, "models_cache.json"),
        loadModels: options.loadCodexModels ?? loadModels,
        createUpstream: options.createCodexUpstream ?? ((value: CodexAuth) => new CodexUpstream(value)),
      });
      await runtime.refreshReadiness();
      return { bindings: runtime.bindings(), runtime };
    }

    const credentials = await readCredentials(provider, provider.credentials, options);
    const bindings = configuredBindings(provider);
    if (credentials.length === 0) return unready(provider, state, "no usable credential", bindings, "no_usable_credential", 0, provider.credentials.length);
    if (provider.type === "openai_responses") {
      const pool = new ApiCredentialPool(credentials);
      const upstream = (options.createResponsesUpstream
        ?? ((baseUrl: string, value: ApiCredentialPool) => new OpenAIResponsesUpstream({
          baseUrl,
          pool: value,
          ...(options.onWarning ? { onFailover: options.onWarning } : {}),
        })))(provider.baseUrl, pool);
      return {
        bindings,
        runtime: apiRuntime(provider, state, upstream, null, pool, provider.credentials.length),
      };
    }
    const pool = new ClinePassPool(credentials);
    const client = (options.createChatClient ?? ((baseUrl: string, value: ClinePassPool) => new ClinePassClient({
      baseUrl,
      pool: value,
      chatCompatibility: "standard",
      providerName: provider.name,
      ...(options.onWarning ? { onFailover: options.onWarning } : {}),
    })))(provider.baseUrl, pool);
    return {
      bindings,
      runtime: apiRuntime(provider, state, null, client, pool, provider.credentials.length),
    };
  } catch (error) {
    warnInitializationFailure(provider, error, options.onWarning);
    return unready(provider, state, errorMessage(error), configuredBindings(provider), "provider_initialization_failed", 0, configuredCredentialTotal(provider));
  }
}

async function readCredentials(
  provider: ProviderConfig,
  configured: readonly ApiCredentialConfig[],
  options: Required<Pick<ProviderRegistryOptions, "readProjectCredential" | "readLegacyClinePassCredential">> & ProviderRegistryOptions,
): Promise<ApiCredential[]> {
  const credentials: ApiCredential[] = [];
  const failures: Array<{ credential: ApiCredentialConfig; error: unknown }> = [];
  for (const credential of configured) {
    try {
      const key = credential.source === "project_keychain"
        ? await options.readProjectCredential(provider.id, credential.id)
        : await options.readLegacyClinePassCredential(credential.slot);
      if (key) credentials.push({ id: credential.id, label: credential.label, key });
    } catch (error) {
      failures.push({ credential, error });
    }
  }
  if (credentials.length === 0 && failures.length > 0) throw failures[0]!.error;
  for (const { credential, error } of failures) {
    try {
      options.onWarning?.(`Provider ${provider.name} could not read credential ${credential.label} (${credential.id}): ${errorMessage(error)}`);
    } catch {
      // Diagnostics must not make a usable sibling credential unavailable.
    }
  }
  return credentials;
}

function binding(
  provider: ProviderConfig,
  alias: string,
  upstreamModel: string,
  options: Partial<Pick<ProviderModelBinding, "fixedReasoningEffort" | "chatCompatibility" | "capabilities" | "cursorMaxMode" | "codexModel" | "hiddenAliases">> = {},
): ProviderModelBinding {
  return {
    alias,
    upstreamModel,
    providerId: provider.id,
    providerName: provider.name,
    providerType: provider.type,
    fixedReasoningEffort: options.fixedReasoningEffort ?? null,
    chatCompatibility: options.chatCompatibility ?? null,
    capabilities: options.capabilities ? structuredClone(options.capabilities) : null,
    cursorMaxMode: options.cursorMaxMode ?? false,
    codexModel: options.codexModel ?? null,
    hiddenAliases: options.hiddenAliases ?? [],
  };
}

function configuredBindings(provider: ProviderConfig): ProviderModelBinding[] {
  return provider.models.map((configured) => binding(provider, configured.alias, configured.upstreamModel, {
    fixedReasoningEffort: provider.type === "codex_subscription" && "reasoningEffort" in configured
      ? configured.reasoningEffort ?? null : null,
    chatCompatibility: provider.type === "openai_chat_completions" && "chatCompatibility" in configured
      ? configured.chatCompatibility ?? null : null,
    capabilities: configured.capabilities ?? null,
    cursorMaxMode: configured.cursorMaxMode ?? false,
    hiddenAliases: provider.type === "codex_subscription"
      ? codexCompatibilityAliases(configured.alias, configured.upstreamModel, "reasoningEffort" in configured ? configured.reasoningEffort : undefined)
      : provider.type === "openai_chat_completions"
        ? clineCompatibilityAliases(configured.alias, configured.upstreamModel)
        : [],
  }));
}

function configuredCredentialTotal(provider: ProviderConfig): number | null {
  return provider.type === "codex_subscription" ? null : provider.credentials.length;
}

function warnInitializationFailure(
  provider: ProviderConfig,
  error: unknown,
  onWarning: ProviderRegistryOptions["onWarning"],
): void {
  try {
    onWarning?.(`Provider ${provider.name} initialization failed: ${errorMessage(error)}`);
  } catch {
    // Diagnostics must not make another provider unavailable.
  }
}

function apiRuntime(
  config: ProviderConfig,
  state: ConversationStateStore,
  responsesUpstream: OpenAIResponsesUpstream | null,
  chatClient: ClinePassClient | null,
  pool: ApiCredentialPool,
  configuredTotal: number,
): ProviderRuntime {
  return {
    config,
    state,
    codexUpstream: null,
    responsesUpstream,
    chatClient,
    readiness: () => pool.usableCount > 0
      ? { ready: true, reasonCode: null, reason: null, available: pool.usableCount, total: configuredTotal }
      : { ready: false, reasonCode: "all_credentials_rejected", reason: "all credentials were rejected", available: 0, total: configuredTotal },
    refreshReadiness: async () => {},
    observeFailure: () => {},
    close: () => {},
  };
}

function unready(
  config: ProviderConfig,
  state: ConversationStateStore,
  reason: string,
  bindings = configuredBindings(config),
  reasonCode = "provider_initialization_failed",
  available: number | null = null,
  total: number | null = null,
): { runtime: ProviderRuntime; bindings: ProviderModelBinding[] } {
  return {
    bindings,
    runtime: {
      config,
      state,
      codexUpstream: null,
      responsesUpstream: null,
      chatClient: null,
      readiness: () => ({ ready: false, reasonCode, reason, available, total }),
      refreshReadiness: async () => {},
      observeFailure: () => {},
      close: () => {},
    },
  };
}

class CodexProviderRuntime implements ProviderRuntime {
  readonly responsesUpstream = null;
  readonly chatClient = null;
  private upstream: UpstreamTransport | null = null;
  private models: PublishedModel[] = [];
  private ready = false;
  private reasonCode: string | null = "provider_initialization_failed";
  private reason: string | null = "Codex provider has not been validated";
  private currentAccessToken: string | null = null;
  private currentAccessTokenKnown = false;
  private rejectedAccessToken: string | null = null;
  private rejectedTokenNeedsCapture = false;
  private refreshPromise: Promise<void> | null = null;
  private closed = false;

  constructor(
    readonly config: Extract<ProviderConfig, { type: "codex_subscription" }>,
    readonly state: ConversationStateStore,
    private readonly options: {
      auth: CodexAuth;
      modelsPath: string;
      loadModels: (path: string) => Promise<PublishedModel[]>;
      createUpstream: (auth: CodexAuth) => UpstreamTransport;
    },
  ) {}

  get codexUpstream(): UpstreamTransport | null {
    if (!this.upstream) return null;
    return {
      start: async (request) => {
        try {
          const response = await this.upstream!.start(request);
          await this.captureCurrentAccessToken();
          return response;
        } catch (error) {
          if (!await this.captureCurrentAccessToken()) this.rejectedTokenNeedsCapture = true;
          this.observeFailure(error);
          throw error;
        }
      },
    };
  }

  readiness(): ReturnType<ProviderRuntime["readiness"]> {
    return { ready: this.ready, reasonCode: this.reasonCode, reason: this.reason, available: null, total: null };
  }

  bindings(): ProviderModelBinding[] {
    return this.config.models.map((configured) => binding(this.config, configured.alias, configured.upstreamModel, {
      fixedReasoningEffort: configured.reasoningEffort ?? null,
      capabilities: configured.capabilities ?? null,
      cursorMaxMode: configured.cursorMaxMode ?? false,
      codexModel: this.models.find((candidate) => candidate.slug === configured.upstreamModel) ?? null,
      hiddenAliases: codexCompatibilityAliases(configured.alias, configured.upstreamModel, configured.reasoningEffort),
    }));
  }

  refreshReadiness(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.refreshOnce().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  observeFailure(error: unknown): void {
    if (!(error instanceof AppError) || error.type !== "authentication_error" || ![401, 403].includes(error.status) || error.retryable) return;
    if (!this.rejectedTokenNeedsCapture) {
      if (!this.currentAccessTokenKnown || this.currentAccessToken === null) this.rejectedTokenNeedsCapture = true;
      else this.rejectedAccessToken = this.currentAccessToken;
    }
    this.ready = false;
    this.reasonCode = "codex_auth_rejected";
    this.reason = "Codex authentication was rejected; run `codex login`";
  }

  close(): void {
    this.closed = true;
    const close = (this.upstream as { close?: () => void } | null)?.close;
    close?.call(this.upstream);
  }

  private async refreshOnce(): Promise<void> {
    try {
      const snapshot = await this.options.auth.snapshot();
      const models = await this.options.loadModels(this.options.modelsPath);
      for (const configured of this.config.models) {
        const model = models.find((candidate) => candidate.slug === configured.upstreamModel);
        if (!model) throw new Error(`model ${configured.upstreamModel} is absent from the Codex model cache`);
        if (configured.reasoningEffort && !model.supportedReasoningEfforts.includes(configured.reasoningEffort)) {
          throw new Error(`reasoning effort ${configured.reasoningEffort} is not supported by ${configured.upstreamModel}`);
        }
      }
      if (this.rejectedTokenNeedsCapture) {
        this.currentAccessToken = snapshot.accessToken;
        this.currentAccessTokenKnown = true;
        this.rejectedAccessToken = snapshot.accessToken;
        this.rejectedTokenNeedsCapture = false;
        return;
      }
      if (this.rejectedAccessToken !== null && snapshot.accessToken === this.rejectedAccessToken) return;
      if (this.closed) return;
      this.currentAccessToken = snapshot.accessToken;
      this.currentAccessTokenKnown = true;
      this.rejectedAccessToken = null;
      this.models = models;
      this.upstream ??= this.options.createUpstream(this.options.auth);
      this.ready = true;
      this.reasonCode = null;
      this.reason = null;
    } catch (error) {
      if (this.closed) return;
      this.ready = false;
      this.reasonCode = error instanceof AppError && error.type === "authentication_error"
        ? "codex_auth_invalid"
        : "codex_model_cache_invalid";
      this.reason = errorMessage(error);
    }
  }

  private async captureCurrentAccessToken(): Promise<boolean> {
    try {
      this.currentAccessToken = (await this.options.auth.snapshot()).accessToken;
      this.currentAccessTokenKnown = true;
      return true;
    } catch {
      this.currentAccessTokenKnown = false;
      // The periodic readiness refresh owns local auth-file diagnostics.
      return false;
    }
  }
}

function codexCompatibilityAliases(alias: string, upstreamModel: string, effort: string | undefined): string[] {
  return alias === "ccl-gpt-5.6-sol-max" && upstreamModel === "gpt-5.6-sol" && effort === "max"
    ? ["ccl-gpt-5.6-sol", "gpt-5.6-sol", "ccl/gpt-5.6-sol"]
    : [];
}

function clineCompatibilityAliases(alias: string, upstreamModel: string): string[] {
  return alias === "ccl-kimi-k3" && upstreamModel === "cline-pass/kimi-k3"
    ? ["cline-pass/kimi-k3"]
    : [];
}

export function chatModelForBinding(binding: ProviderModelBinding): ClinePassModel {
  return {
    publicId: binding.alias,
    upstreamId: binding.upstreamModel,
    displayName: `${binding.alias} (${binding.providerName})`,
    contextWindowTokens: binding.capabilities?.contextWindowTokens ?? null,
    maxOutputTokens: binding.capabilities?.maxOutputTokens ?? null,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
