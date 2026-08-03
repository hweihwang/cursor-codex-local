import { join } from "node:path";
import { CodexAuth } from "./auth/codex-auth.ts";
import { LIFECYCLE_LOCK_PATH } from "./constants.ts";
import { loadModels } from "./models.ts";
import { acquireProcessLock } from "./process-lock.ts";
import {
  ProviderConfigStore,
  configuredAliases,
  migrateLegacyConfig,
  normalizeProviderBaseUrl,
  parseProvidersConfig,
  resolveProvider,
  type ChatCompatibility,
  type CodexProviderConfig,
  type LegacyMigrationOptions,
  type ModelCapabilities,
  type OpenAIChatCompletionsProviderConfig,
  type OpenAIResponsesProviderConfig,
  type ProviderConfig,
  type ProvidersConfig,
} from "./provider-config.ts";
import { readRuntimeState, runtimeIsFreshState } from "./runtime.ts";
import { ProviderCredentialStore } from "./security/keychain.ts";
import type { JsonObject, RuntimeState } from "./types.ts";

const PROVIDER_TEST_TIMEOUT_MS = 15_000;
const MAX_PROVIDER_TEST_BODY_BYTES = 4 * 1024 * 1024;

export type RestartOutcome = "restarted" | "stopped" | "not-running";

export interface MutationOutcome {
  restart: RestartOutcome;
  inFlightRequests: number;
}

export type AddProviderInput =
  | {
    name: string;
    type: "codex_subscription";
    codexHome: string;
    alias: string;
    upstreamModel: string;
    reasoningEffort?: string;
    nativeWebSearch?: boolean;
    capabilities?: ModelCapabilities;
    cursorMaxMode?: boolean;
  }
  | {
    name: string;
    type: "openai_responses" | "openai_chat_completions";
    baseUrl?: string;
    credentialLabel: string;
    credentialSecret: string;
    alias: string;
    upstreamModel: string;
    chatCompatibility?: ChatCompatibility;
    capabilities?: ModelCapabilities;
    cursorMaxMode?: boolean;
  };

export interface EditProviderInput {
  name?: string;
  codexHome?: string;
  baseUrl?: string;
  nativeWebSearch?: boolean;
}

export interface AddModelInput {
  alias: string;
  upstreamModel: string;
  reasoningEffort?: string;
  chatCompatibility?: ChatCompatibility;
  capabilities?: ModelCapabilities;
  cursorMaxMode?: boolean;
}

export interface EditModelInput {
  capabilities?: ModelCapabilities | null;
  cursorMaxMode?: boolean;
}

export interface ProviderControlsOptions {
  store?: ProviderConfigStore;
  credentialStore?: CredentialStore;
  migration?: LegacyMigrationOptions;
  restart?: () => Promise<RestartOutcome>;
  readRuntime?: () => Promise<RuntimeState | null>;
  lockPath?: string;
  fetchImpl?: typeof fetch;
  validateCodexProvider?: (provider: CodexProviderConfig) => Promise<number>;
}

export interface CredentialStore {
  get(providerId: string, credentialId: string): Promise<string | null>;
  set(providerId: string, credentialId: string, secret: string): Promise<void>;
  delete(providerId: string, credentialId: string): Promise<boolean>;
}

export class ProviderControls {
  private readonly store: ProviderConfigStore;
  private readonly credentialStore: CredentialStore;
  private readonly migration: LegacyMigrationOptions;
  private readonly restart: () => Promise<RestartOutcome>;
  private readonly readRuntime: () => Promise<RuntimeState | null>;
  private readonly lockPath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly validateCodex: (provider: CodexProviderConfig) => Promise<number>;
  private operationQueue: Promise<void> = Promise.resolve();

  constructor(options: ProviderControlsOptions = {}) {
    this.store = options.store ?? new ProviderConfigStore();
    this.credentialStore = options.credentialStore ?? new ProviderCredentialStore();
    this.migration = options.migration ?? {};
    this.restart = options.restart ?? (async () => "not-running");
    this.readRuntime = options.readRuntime ?? (() => readRuntimeState());
    this.lockPath = options.lockPath ?? LIFECYCLE_LOCK_PATH;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.validateCodex = options.validateCodexProvider ?? validateCodexProvider;
  }

  async config(): Promise<ProvidersConfig> {
    return this.withLock(() => this.store.readOrMigrate(this.migration));
  }

  async listProviders(): Promise<ProviderConfig[]> {
    return structuredClone((await this.config()).providers);
  }

  async runtime(): Promise<RuntimeState | null> {
    return this.readRuntime();
  }

  async testProvider(reference: string): Promise<{ ok: boolean; message: string; discoveredModels: number | null; limitation: boolean }> {
    return this.withLock(async () => {
      const config = await this.currentConfig();
      const provider = resolveProvider(config, reference);
      if (provider.type === "codex_subscription") {
        try {
          const discoveredModels = await this.validateCodex(provider);
          return { ok: true, message: "Codex auth and model cache are ready", discoveredModels, limitation: false };
        } catch (error) {
          return { ok: false, message: errorMessage(error), discoveredModels: null, limitation: false };
        }
      }
      let attempted = 0;
      let lastFailure: string | null = null;
      for (const credential of provider.credentials) {
        let secret: string | null;
        try {
          secret = credential.source === "project_keychain"
            ? await this.credentialStore.get(provider.id, credential.id)
            : await this.migration.readLegacyClinePassCredential?.(credential.slot) ?? null;
        } catch (error) {
          lastFailure = `credential could not be read: ${errorMessage(error)}`;
          continue;
        }
        if (!secret) continue;
        attempted += 1;
        const signal = AbortSignal.timeout(PROVIDER_TEST_TIMEOUT_MS);
        try {
          const response = await this.fetchImpl(`${provider.baseUrl}/models`, {
            method: "GET",
            headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
            redirect: "error",
            signal,
          });
          if (response.status === 404 || response.status === 405) {
            await response.body?.cancel().catch(() => {});
            return { ok: false, message: "This endpoint does not support authenticated /models discovery; no generation was attempted", discoveredModels: null, limitation: true };
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            lastFailure = `authenticated /models returned HTTP ${response.status}`;
            if (credentialFailureMayBeLocal(response.status)) continue;
            return { ok: false, message: lastFailure, discoveredModels: null, limitation: false };
          }
          const body = await readProviderTestJson(response.body, signal);
          if (!Array.isArray(body.data)) throw new Error("authenticated /models JSON must contain a data array");
          const discoveredModels = body.data.length;
          return { ok: true, message: "Authenticated /models discovery succeeded", discoveredModels, limitation: false };
        } catch (error) {
          lastFailure = `provider test failed: ${errorMessage(error)}`;
        }
      }
      return {
        ok: false,
        message: lastFailure ?? (attempted === 0 ? "no usable credential" : "provider test failed"),
        discoveredModels: null,
        limitation: false,
      };
    });
  }

  async addProvider(input: AddProviderInput): Promise<{ provider: ProviderConfig; outcome: MutationOutcome }> {
    return this.withLock(async () => {
      const current = await this.currentConfig();
      const providerId = crypto.randomUUID();
      let createdCredentialId: string | null = null;
      let provider: ProviderConfig;
      if (input.type === "codex_subscription") {
        const model = {
          alias: input.alias,
          upstreamModel: input.upstreamModel,
          ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
          ...modelSettings(input),
        };
        provider = {
          id: providerId,
          name: input.name,
          type: input.type,
          codexHome: input.codexHome,
          experimental: { nativeWebSearch: input.nativeWebSearch ?? false },
          models: [model],
        };
      } else {
        if (input.type === "openai_responses" && input.chatCompatibility !== undefined) {
          throw new Error("chatCompatibility is valid only for Chat Completions providers");
        }
        const credentialId = crypto.randomUUID();
        createdCredentialId = credentialId;
        const model = input.type === "openai_chat_completions"
          ? {
            alias: input.alias,
            upstreamModel: input.upstreamModel,
            ...(input.chatCompatibility === undefined ? {} : { chatCompatibility: input.chatCompatibility }),
            ...modelSettings(input),
          }
          : { alias: input.alias, upstreamModel: input.upstreamModel, ...modelSettings(input) };
        provider = {
          id: providerId,
          name: input.name,
          type: input.type,
          baseUrl: normalizeProviderBaseUrl(input.baseUrl ?? "https://api.openai.com/v1"),
          credentials: [{ id: credentialId, label: input.credentialLabel, source: "project_keychain" }],
          models: [model],
        } as OpenAIResponsesProviderConfig | OpenAIChatCompletionsProviderConfig;
      }
      const candidate = parseProvidersConfig({
        ...current,
        defaultModel: current.defaultModel ?? provider.models[0]!.alias,
        providers: [...current.providers, provider],
      });
      const validatedProvider = candidate.providers.find((value) => value.id === providerId)!;
      if (validatedProvider.type === "codex_subscription") await this.validateCodex(validatedProvider);
      let credentialWritten = false;
      try {
        if (createdCredentialId !== null && input.type !== "codex_subscription") {
          await this.credentialStore.set(providerId, createdCredentialId, input.credentialSecret);
          credentialWritten = true;
        }
        await this.store.write(candidate);
      } catch (error) {
        if (createdCredentialId !== null) {
          try {
            const removed = await this.credentialStore.delete(providerId, createdCredentialId);
            if (credentialWritten && !removed) throw new Error(`credential ${createdCredentialId} could not be deleted`);
          } catch (rollbackError) {
            throw keychainRollbackError(error, rollbackError);
          }
        }
        throw error;
      }
      return { provider: structuredClone(provider), outcome: await this.mutationOutcome() };
    });
  }

  async editProvider(reference: string, input: EditProviderInput): Promise<{ provider: ProviderConfig; outcome: MutationOutcome }> {
    return this.withLock(async () => {
      if (Object.keys(input).length === 0) throw new Error("provider edit must change at least one field");
      const current = await this.currentConfig();
      const existing = resolveProvider(current, reference);
      let edited: ProviderConfig;
      if (existing.type === "codex_subscription") {
        if (input.baseUrl !== undefined) throw new Error("baseUrl is not valid for a Codex subscription provider");
        edited = {
          ...existing,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.codexHome === undefined ? {} : { codexHome: input.codexHome }),
          experimental: {
            nativeWebSearch: input.nativeWebSearch ?? existing.experimental.nativeWebSearch,
          },
        };
      } else {
        if (input.codexHome !== undefined || input.nativeWebSearch !== undefined) {
          throw new Error("codexHome and nativeWebSearch are valid only for Codex subscription providers");
        }
        edited = {
          ...existing,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
        };
      }
      const candidate = parseProvidersConfig({
        ...current,
        providers: current.providers.map((provider) => provider.id === existing.id ? edited : provider),
      });
      const validatedProvider = candidate.providers.find((provider) => provider.id === existing.id)!;
      if (validatedProvider.type === "codex_subscription" && input.codexHome !== undefined) {
        await this.validateCodex(validatedProvider);
      }
      await this.store.write(candidate);
      return { provider: candidate.providers.find((provider) => provider.id === existing.id)!, outcome: await this.mutationOutcome() };
    });
  }

  async removeProvider(reference: string, replacementDefault?: string): Promise<MutationOutcome> {
    return this.withLock(async () => {
      const current = await this.currentConfig();
      const provider = resolveProvider(current, reference);
      const removedAliases = new Set(provider.models.map((model) => model.alias));
      const remainingProviders = current.providers.filter((candidate) => candidate.id !== provider.id);
      const remainingAliases = remainingProviders.flatMap((candidate) => candidate.models.map((model) => model.alias));
      const defaultModel = current.defaultModel && removedAliases.has(current.defaultModel)
        ? replacementDefault ?? (remainingAliases.length === 0 ? null : invalidReplacement())
        : current.defaultModel;
      const candidate = parseProvidersConfig({ ...current, defaultModel, providers: remainingProviders });
      const credentialIds = provider.type === "codex_subscription"
        ? []
        : provider.credentials.flatMap((credential) => credential.source === "project_keychain" ? [credential.id] : []);
      await this.deleteCredentialsThenWrite(provider.id, credentialIds, candidate);
      return this.mutationOutcome();
    });
  }

  async setCredential(
    reference: string,
    input: { credentialId?: string; label?: string; secret: string },
  ): Promise<{ credentialId: string; outcome: MutationOutcome }> {
    return this.withLock(async () => {
      const current = await this.currentConfig();
      const provider = resolveProvider(current, reference);
      if (provider.type === "codex_subscription") throw new Error("Codex subscription credentials are owned by the Codex home");
      const existing = input.credentialId
        ? provider.credentials.find((credential) => credential.id === input.credentialId)
        : undefined;
      if (input.credentialId && !existing) throw new Error(`credential not found: ${input.credentialId}`);
      if (existing?.source !== undefined && existing.source !== "project_keychain") {
        throw new Error("external legacy credentials cannot be replaced");
      }
      if (!existing && provider.credentials.length >= 8) throw new Error("a provider may own at most 8 credentials");
      const credentialId = existing?.id ?? crypto.randomUUID();
      const created = !existing;
      const credentials = created
        ? [...provider.credentials, { id: credentialId, label: input.label ?? `Credential ${provider.credentials.length + 1}`, source: "project_keychain" as const }]
        : provider.credentials.map((credential) => credential.id === credentialId && input.label !== undefined
          ? { ...credential, label: input.label }
          : credential);
      const updated = { ...provider, credentials };
      const candidate = parseProvidersConfig({
        ...current,
        providers: current.providers.map((value) => value.id === provider.id ? updated : value),
      });
      const previousSecret = existing ? await this.credentialStore.get(provider.id, credentialId) : null;
      let credentialWritten = false;
      try {
        await this.credentialStore.set(provider.id, credentialId, input.secret);
        credentialWritten = true;
        await this.store.write(candidate);
      } catch (error) {
        try {
          if (!created && previousSecret !== null) {
            await this.credentialStore.set(provider.id, credentialId, previousSecret);
          } else {
            const removed = await this.credentialStore.delete(provider.id, credentialId);
            if (credentialWritten && !removed) throw new Error(`credential ${credentialId} could not be deleted`);
          }
        } catch (rollbackError) {
          throw keychainRollbackError(error, rollbackError);
        }
        throw error;
      }
      return { credentialId, outcome: await this.mutationOutcome() };
    });
  }

  async removeCredential(reference: string, credentialId: string): Promise<MutationOutcome> {
    return this.withLock(async () => {
      const current = await this.currentConfig();
      const provider = resolveProvider(current, reference);
      if (provider.type === "codex_subscription") throw new Error("Codex subscription credentials are owned by the Codex home");
      const credential = provider.credentials.find((candidate) => candidate.id === credentialId);
      if (!credential) throw new Error(`credential not found: ${credentialId}`);
      if (credential.source !== "project_keychain") throw new Error("external legacy credentials cannot be removed");
      const updated = { ...provider, credentials: provider.credentials.filter((candidate) => candidate.id !== credentialId) };
      const candidate = parseProvidersConfig({
        ...current,
        providers: current.providers.map((value) => value.id === provider.id ? updated : value),
      });
      await this.deleteCredentialsThenWrite(provider.id, [credential.id], candidate);
      return this.mutationOutcome();
    });
  }

  async addModel(reference: string, input: AddModelInput): Promise<{ alias: string; outcome: MutationOutcome }> {
    return this.withLock(async () => {
      const current = await this.currentConfig();
      const provider = resolveProvider(current, reference);
      let model;
      if (provider.type === "codex_subscription") {
        if (input.chatCompatibility !== undefined) throw new Error("chatCompatibility is valid only for Chat Completions providers");
        model = {
          alias: input.alias,
          upstreamModel: input.upstreamModel,
          ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
          ...modelSettings(input),
        };
      } else if (provider.type === "openai_chat_completions") {
        if (input.reasoningEffort !== undefined) throw new Error("reasoningEffort aliases are valid only for Codex subscription providers");
        model = {
          alias: input.alias,
          upstreamModel: input.upstreamModel,
          ...(input.chatCompatibility === undefined ? {} : { chatCompatibility: input.chatCompatibility }),
          ...modelSettings(input),
        };
      } else {
        if (input.reasoningEffort !== undefined || input.chatCompatibility !== undefined) {
          throw new Error("Responses model mappings do not accept Codex or Chat compatibility fields");
        }
        model = { alias: input.alias, upstreamModel: input.upstreamModel, ...modelSettings(input) };
      }
      const updated = { ...provider, models: [...provider.models, model] } as ProviderConfig;
      const candidate = parseProvidersConfig({
        ...current,
        defaultModel: current.defaultModel ?? input.alias,
        providers: current.providers.map((value) => value.id === provider.id ? updated : value),
      });
      const validatedProvider = candidate.providers.find((value) => value.id === provider.id)!;
      if (validatedProvider.type === "codex_subscription") await this.validateCodex(validatedProvider);
      await this.store.write(candidate);
      return { alias: input.alias, outcome: await this.mutationOutcome() };
    });
  }

  async editModel(alias: string, input: EditModelInput): Promise<{ alias: string; outcome: MutationOutcome }> {
    return this.withLock(async () => {
      if (input.capabilities === undefined && input.cursorMaxMode === undefined) {
        throw new Error("model edit must change capabilities or Cursor Max Mode");
      }
      const current = await this.currentConfig();
      const provider = current.providers.find((candidate) => candidate.models.some((model) => model.alias === alias));
      if (!provider) throw new Error(`model alias not found: ${alias}`);
      const models = provider.models.map((model) => {
        if (model.alias !== alias) return model;
        const updated = { ...model } as typeof model & { capabilities?: ModelCapabilities; cursorMaxMode?: boolean };
        if (input.capabilities === null) delete updated.capabilities;
        else if (input.capabilities !== undefined) updated.capabilities = structuredClone(input.capabilities);
        if (input.cursorMaxMode !== undefined) updated.cursorMaxMode = input.cursorMaxMode;
        if (input.capabilities === null && input.cursorMaxMode === undefined) updated.cursorMaxMode = false;
        return updated;
      });
      const updated = { ...provider, models } as ProviderConfig;
      const candidate = parseProvidersConfig({
        ...current,
        providers: current.providers.map((value) => value.id === provider.id ? updated : value),
      });
      await this.store.write(candidate);
      return { alias, outcome: await this.mutationOutcome() };
    });
  }

  async removeModel(alias: string, replacementDefault?: string): Promise<MutationOutcome> {
    return this.withLock(async () => {
      const current = await this.currentConfig();
      const provider = current.providers.find((candidate) => candidate.models.some((model) => model.alias === alias));
      if (!provider) throw new Error(`model alias not found: ${alias}`);
      const remainingAliases = configuredAliases(current).filter((candidate) => candidate !== alias);
      const defaultModel = current.defaultModel === alias
        ? replacementDefault ?? (remainingAliases.length === 0 ? null : invalidReplacement())
        : current.defaultModel;
      const updated = { ...provider, models: provider.models.filter((model) => model.alias !== alias) } as ProviderConfig;
      const candidate = parseProvidersConfig({
        ...current,
        defaultModel,
        providers: current.providers.map((value) => value.id === provider.id ? updated : value),
      });
      await this.store.write(candidate);
      return this.mutationOutcome();
    });
  }

  async setDefault(alias: string): Promise<MutationOutcome> {
    return this.withLock(async () => {
      const current = await this.currentConfig();
      const candidate = parseProvidersConfig({ ...current, defaultModel: alias });
      await this.store.write(candidate);
      return this.mutationOutcome();
    });
  }

  private async mutationOutcome(): Promise<MutationOutcome> {
    const runtime = await this.readRuntime().catch(() => null);
    const inFlightRequests = runtimeIsFreshState(runtime)
      && typeof runtime.inFlightRequests === "number" && Number.isSafeInteger(runtime.inFlightRequests)
      ? Math.max(0, runtime.inFlightRequests)
      : 0;
    return { restart: await this.restart(), inFlightRequests };
  }

  private async deleteCredentialsThenWrite(
    providerId: string,
    credentialIds: readonly string[],
    candidate: ProvidersConfig,
  ): Promise<void> {
    const previous = await Promise.all(credentialIds.map(async (credentialId) => ({
      credentialId,
      secret: await this.credentialStore.get(providerId, credentialId),
    })));
    try {
      for (const credential of previous) {
        const removed = await this.credentialStore.delete(providerId, credential.credentialId);
        if (credential.secret !== null && !removed) throw new Error(`credential ${credential.credentialId} could not be deleted`);
      }
      await this.store.write(candidate);
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const credential of previous) {
        if (credential.secret === null) continue;
        await this.credentialStore.set(providerId, credential.credentialId, credential.secret!)
          .catch((rollbackError) => rollbackErrors.push(errorMessage(rollbackError)));
      }
      if (rollbackErrors.length > 0) {
        throw new Error(`${errorMessage(error)}; Keychain rollback failed: ${rollbackErrors.join("; ")}`, { cause: error });
      }
      throw error;
    }
  }

  private async currentConfig(): Promise<ProvidersConfig> {
    return await this.store.read() ?? migrateLegacyConfig(this.migration);
  }

  private withLock<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.operationQueue.then(async () => {
      const release = await acquireProcessLock(this.lockPath);
      try {
        return await action();
      } finally {
        await release();
      }
    });
    this.operationQueue = operation.then(() => {}, () => {});
    return operation;
  }
}

function invalidReplacement(): never {
  throw new Error("removing the default model requires a replacement default in the same operation");
}

function modelSettings(input: { capabilities?: ModelCapabilities; cursorMaxMode?: boolean }): {
  capabilities?: ModelCapabilities;
  cursorMaxMode?: boolean;
} {
  return {
    ...(input.capabilities === undefined ? {} : { capabilities: structuredClone(input.capabilities) }),
    ...(input.cursorMaxMode === undefined ? {} : { cursorMaxMode: input.cursorMaxMode }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function keychainRollbackError(error: unknown, rollbackError: unknown): Error {
  return new Error(`${errorMessage(error)}; Keychain rollback failed: ${errorMessage(rollbackError)}`, { cause: error });
}

function credentialFailureMayBeLocal(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 408 || status === 409
    || status === 425 || status === 429 || status >= 500;
}

async function readProviderTestJson(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<JsonObject> {
  if (!body) throw new Error("authenticated /models returned an empty body");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let completed = false;
  try {
    while (true) {
      const { value, done } = await readProviderTestChunk(reader, signal);
      if (done) break;
      if (!value) continue;
      length += value.byteLength;
      if (length > MAX_PROVIDER_TEST_BODY_BYTES) {
        throw new Error(`authenticated /models body exceeds ${MAX_PROVIDER_TEST_BODY_BYTES} bytes`);
      }
      chunks.push(value);
    }
    completed = true;
  } finally {
    if (!completed) await reader.cancel("provider test body reader stopped").catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch (error) {
    throw new Error(`authenticated /models returned invalid JSON: ${errorMessage(error)}`, { cause: error });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("authenticated /models JSON must be an object");
  }
  return value as JsonObject;
}

function readProviderTestChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array | undefined }> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([reader.read(), aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

async function validateCodexProvider(provider: CodexProviderConfig): Promise<number> {
  await new CodexAuth({ path: join(provider.codexHome, "auth.json") }).snapshot();
  const models = await loadModels(join(provider.codexHome, "models_cache.json"));
  for (const configured of provider.models) {
    const model = models.find((candidate) => candidate.slug === configured.upstreamModel);
    if (!model) throw new Error(`model ${configured.upstreamModel} is absent from the Codex model cache`);
    if (configured.reasoningEffort && !model.supportedReasoningEfforts.includes(configured.reasoningEffort)) {
      throw new Error(`reasoning effort ${configured.reasoningEffort} is unsupported by ${configured.upstreamModel}`);
    }
  }
  return models.length;
}
