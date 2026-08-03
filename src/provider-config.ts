import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  CLINEPASS_BASE_URL,
  CONFIG_PATH,
} from "./constants.ts";
import { atomicWritePrivate, readTextIfExists } from "./fs.ts";

export const PROVIDER_TYPES = [
  "codex_subscription",
  "openai_responses",
  "openai_chat_completions",
] as const;

export type ProviderType = typeof PROVIDER_TYPES[number];
export type ChatCompatibility = "kimi_preserved_thinking";

export const MODEL_CAPABILITY_SOURCES = [
  "provider_documented",
  "live_probe",
  "operator_override",
] as const;

export type ModelCapabilitySource = typeof MODEL_CAPABILITY_SOURCES[number];

export interface ModelCapabilities {
  contextWindowTokens: number;
  maxOutputTokens?: number;
  source: ModelCapabilitySource;
  verifiedAt: string;
}

interface ModelConfigBase {
  alias: string;
  upstreamModel: string;
  capabilities?: ModelCapabilities;
  cursorMaxMode?: boolean;
}

export interface CodexModelConfig extends ModelConfigBase {
  reasoningEffort?: string;
}

export interface ResponsesModelConfig extends ModelConfigBase {}

export interface ChatModelConfig extends ModelConfigBase {
  chatCompatibility?: ChatCompatibility;
}

export interface ProjectCredentialConfig {
  id: string;
  label: string;
  source: "project_keychain";
}

export interface LegacyClinePassCredentialConfig {
  id: string;
  label: string;
  source: "legacy_clinepass";
  slot: number;
}

export type ApiCredentialConfig = ProjectCredentialConfig | LegacyClinePassCredentialConfig;

export interface CodexProviderConfig {
  id: string;
  name: string;
  type: "codex_subscription";
  codexHome: string;
  experimental: {
    nativeWebSearch: boolean;
  };
  models: CodexModelConfig[];
}

export interface OpenAIResponsesProviderConfig {
  id: string;
  name: string;
  type: "openai_responses";
  baseUrl: string;
  credentials: ApiCredentialConfig[];
  models: ResponsesModelConfig[];
}

export interface OpenAIChatCompletionsProviderConfig {
  id: string;
  name: string;
  type: "openai_chat_completions";
  baseUrl: string;
  credentials: ApiCredentialConfig[];
  models: ChatModelConfig[];
}

export type ProviderConfig =
  | CodexProviderConfig
  | OpenAIResponsesProviderConfig
  | OpenAIChatCompletionsProviderConfig;

export interface ProvidersConfig {
  schemaVersion: 1;
  defaultModel: string | null;
  providers: ProviderConfig[];
}

export interface LegacyMigrationOptions {
  codexHome?: string;
  codexAvailable?: () => Promise<boolean>;
  readLegacyClinePassCredential?: (slot: number) => Promise<string | null>;
  clinePassBaseUrl?: string;
  legacyCodexModel?: string;
  legacyCodexEffort?: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const UPSTREAM_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const EFFORT_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_PROVIDERS = 64;
const MAX_MODELS_PER_PROVIDER = 128;
const MAX_CREDENTIALS = 8;
const MAX_NAME_LENGTH = 128;
const MAX_LABEL_LENGTH = 128;
const MAX_CONTEXT_WINDOW_TOKENS = 16_000_000;

export class ProviderConfigStore {
  constructor(readonly path = CONFIG_PATH) {}

  async read(): Promise<ProvidersConfig | null> {
    const raw = await readTextIfExists(this.path);
    if (raw === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch (error) {
      throw new Error(`Could not parse provider config at ${this.path}: ${errorMessage(error)}`, { cause: error });
    }
    return parseProvidersConfig(value);
  }

  async readOrMigrate(options: LegacyMigrationOptions = {}): Promise<ProvidersConfig> {
    const existing = await this.read();
    if (existing) return existing;
    const migrated = await migrateLegacyConfig(options);
    await this.write(migrated);
    return migrated;
  }

  async write(value: ProvidersConfig): Promise<void> {
    const parsed = parseProvidersConfig(value);
    await atomicWritePrivate(this.path, `${JSON.stringify(parsed, null, 2)}\n`);
  }
}

export function parseProvidersConfig(value: unknown): ProvidersConfig {
  const root = object(value, "config");
  exactKeys(root, ["schemaVersion", "defaultModel", "providers"], "config");
  if (root.schemaVersion !== 1) throw new Error("config.schemaVersion must be 1");
  if (root.defaultModel !== null && typeof root.defaultModel !== "string") {
    throw new Error("config.defaultModel must be a model alias or null");
  }
  if (!Array.isArray(root.providers) || root.providers.length > MAX_PROVIDERS) {
    throw new Error(`config.providers must contain at most ${MAX_PROVIDERS} providers`);
  }
  const providers = root.providers.map((provider, index) => parseProvider(provider, `config.providers[${index}]`));
  const providerIds = new Set<string>();
  const providerNames = new Set<string>();
  const aliases = new Set<string>();
  for (const provider of providers) {
    if (providerIds.has(provider.id)) throw new Error(`duplicate provider id: ${provider.id}`);
    providerIds.add(provider.id);
    const foldedName = provider.name.toLocaleLowerCase("en-US");
    if (providerNames.has(foldedName)) throw new Error(`duplicate provider name: ${provider.name}`);
    providerNames.add(foldedName);
    for (const model of provider.models) {
      if (aliases.has(model.alias)) throw new Error(`duplicate model alias: ${model.alias}`);
      aliases.add(model.alias);
    }
  }
  const configuredModels = providers.flatMap((provider) => provider.models.map((model) => ({ provider, model })));
  const migratedCodex = configuredModels.some(({ provider, model }) => provider.type === "codex_subscription"
    && model.alias === "ccl-gpt-5.6-sol-max"
    && model.upstreamModel === "gpt-5.6-sol"
    && "reasoningEffort" in model
    && model.reasoningEffort === "max");
  if (migratedCodex) {
    for (const reserved of ["ccl-gpt-5.6-sol", "gpt-5.6-sol", "ccl/gpt-5.6-sol"]) {
      if (aliases.has(reserved)) throw new Error(`model alias is reserved for migration compatibility: ${reserved}`);
    }
  }
  const migratedCline = configuredModels.some(({ provider, model }) => provider.type === "openai_chat_completions"
    && model.alias === "ccl-kimi-k3"
    && model.upstreamModel === "cline-pass/kimi-k3");
  if (migratedCline && aliases.has("cline-pass/kimi-k3")) {
    throw new Error("model alias is reserved for migration compatibility: cline-pass/kimi-k3");
  }
  const defaultModel = root.defaultModel as string | null;
  if (defaultModel !== null && !aliases.has(defaultModel)) {
    throw new Error(`config.defaultModel does not match a configured alias: ${defaultModel}`);
  }
  if (defaultModel === null && aliases.size > 0) {
    throw new Error("config.defaultModel may be null only when no models are configured");
  }
  return { schemaVersion: 1, defaultModel, providers };
}

function parseProvider(value: unknown, path: string): ProviderConfig {
  const provider = object(value, path);
  const type = provider.type;
  if (!PROVIDER_TYPES.includes(type as ProviderType)) throw new Error(`${path}.type is not supported`);
  const id = uuid(provider.id, `${path}.id`);
  const name = boundedDisplay(provider.name, `${path}.name`, MAX_NAME_LENGTH);
  if (!Array.isArray(provider.models) || provider.models.length < 1) {
    throw new Error(`${path}.models must contain 1 to ${MAX_MODELS_PER_PROVIDER} models`);
  }
  if (provider.models.length > MAX_MODELS_PER_PROVIDER) {
    throw new Error(`${path}.models must contain at most ${MAX_MODELS_PER_PROVIDER} models`);
  }
  if (type === "codex_subscription") {
    exactKeys(provider, ["id", "name", "type", "codexHome", "experimental", "models"], path);
    if (typeof provider.codexHome !== "string" || !isAbsolute(provider.codexHome) || provider.codexHome.includes("\0")) {
      throw new Error(`${path}.codexHome must be an absolute path`);
    }
    const experimental = object(provider.experimental, `${path}.experimental`);
    exactKeys(experimental, ["nativeWebSearch"], `${path}.experimental`);
    if (typeof experimental.nativeWebSearch !== "boolean") {
      throw new Error(`${path}.experimental.nativeWebSearch must be boolean`);
    }
    return {
      id,
      name,
      type,
      codexHome: provider.codexHome,
      experimental: { nativeWebSearch: experimental.nativeWebSearch },
      models: provider.models.map((model, index) => parseCodexModel(model, `${path}.models[${index}]`)),
    };
  }
  exactKeys(provider, ["id", "name", "type", "baseUrl", "credentials", "models"], path);
  if (!Array.isArray(provider.credentials) || provider.credentials.length < 1) {
    throw new Error(`${path}.credentials must contain 1 to ${MAX_CREDENTIALS} credentials`);
  }
  if (provider.credentials.length > MAX_CREDENTIALS) {
    throw new Error(`${path}.credentials must contain at most ${MAX_CREDENTIALS} credentials`);
  }
  const credentials = provider.credentials.map((credential, index) => parseCredential(credential, `${path}.credentials[${index}]`));
  const credentialIds = new Set<string>();
  const legacySlots = new Set<number>();
  for (const credential of credentials) {
    if (credentialIds.has(credential.id)) throw new Error(`duplicate credential id: ${credential.id}`);
    credentialIds.add(credential.id);
    if (credential.source === "legacy_clinepass") {
      if (legacySlots.has(credential.slot)) throw new Error(`duplicate legacy ClinePass slot: ${credential.slot}`);
      legacySlots.add(credential.slot);
    }
  }
  const base = {
    id,
    name,
    baseUrl: normalizeProviderBaseUrl(provider.baseUrl, `${path}.baseUrl`),
    credentials,
  };
  if (type === "openai_responses") {
    return {
      ...base,
      type,
      models: provider.models.map((model, index) => parseResponsesModel(model, `${path}.models[${index}]`)),
    };
  }
  return {
    ...base,
    type: "openai_chat_completions",
    models: provider.models.map((model, index) => parseChatModel(model, `${path}.models[${index}]`)),
  };
}

function parseCodexModel(value: unknown, path: string): CodexModelConfig {
  const model = object(value, path);
  exactKeys(model, ["alias", "upstreamModel", "reasoningEffort", "capabilities", "cursorMaxMode"], path, ["reasoningEffort", "capabilities", "cursorMaxMode"]);
  const parsed: CodexModelConfig = parseModelBase(model, path);
  if (model.reasoningEffort !== undefined) {
    if (typeof model.reasoningEffort !== "string" || !EFFORT_PATTERN.test(model.reasoningEffort)) {
      throw new Error(`${path}.reasoningEffort is invalid`);
    }
    parsed.reasoningEffort = model.reasoningEffort;
  }
  return parsed;
}

function parseResponsesModel(value: unknown, path: string): ResponsesModelConfig {
  const model = object(value, path);
  exactKeys(model, ["alias", "upstreamModel", "capabilities", "cursorMaxMode"], path, ["capabilities", "cursorMaxMode"]);
  return parseModelBase(model, path);
}

function parseChatModel(value: unknown, path: string): ChatModelConfig {
  const model = object(value, path);
  exactKeys(model, ["alias", "upstreamModel", "chatCompatibility", "capabilities", "cursorMaxMode"], path, ["chatCompatibility", "capabilities", "cursorMaxMode"]);
  const parsed: ChatModelConfig = parseModelBase(model, path);
  if (model.chatCompatibility !== undefined) {
    if (model.chatCompatibility !== "kimi_preserved_thinking") throw new Error(`${path}.chatCompatibility is invalid`);
    parsed.chatCompatibility = model.chatCompatibility;
  }
  return parsed;
}

function parseModelBase(model: Record<string, unknown>, path: string): ModelConfigBase {
  if (typeof model.alias !== "string" || !ALIAS_PATTERN.test(model.alias)) throw new Error(`${path}.alias is invalid`);
  if (typeof model.upstreamModel !== "string" || !UPSTREAM_MODEL_PATTERN.test(model.upstreamModel)) {
    throw new Error(`${path}.upstreamModel is invalid`);
  }
  const capabilities = model.capabilities === undefined ? undefined : parseModelCapabilities(model.capabilities, `${path}.capabilities`);
  if (model.cursorMaxMode !== undefined && typeof model.cursorMaxMode !== "boolean") {
    throw new Error(`${path}.cursorMaxMode must be boolean`);
  }
  if (model.cursorMaxMode === true && (!capabilities || capabilities.contextWindowTokens <= 200_000)) {
    throw new Error(`${path}.cursorMaxMode requires a verified context window above 200000 tokens`);
  }
  return {
    alias: model.alias,
    upstreamModel: model.upstreamModel,
    ...(capabilities ? { capabilities } : {}),
    ...(model.cursorMaxMode === undefined ? {} : { cursorMaxMode: model.cursorMaxMode }),
  };
}

function parseModelCapabilities(value: unknown, path: string): ModelCapabilities {
  const capabilities = object(value, path);
  exactKeys(capabilities, ["contextWindowTokens", "maxOutputTokens", "source", "verifiedAt"], path, ["maxOutputTokens"]);
  const contextWindowTokens = boundedTokenCount(capabilities.contextWindowTokens, `${path}.contextWindowTokens`);
  const maxOutputTokens = capabilities.maxOutputTokens === undefined
    ? undefined
    : boundedTokenCount(capabilities.maxOutputTokens, `${path}.maxOutputTokens`);
  if (maxOutputTokens !== undefined && maxOutputTokens > contextWindowTokens) {
    throw new Error(`${path}.maxOutputTokens must not exceed contextWindowTokens`);
  }
  if (!MODEL_CAPABILITY_SOURCES.includes(capabilities.source as ModelCapabilitySource)) {
    throw new Error(`${path}.source is invalid`);
  }
  if (typeof capabilities.verifiedAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(capabilities.verifiedAt)) {
    throw new Error(`${path}.verifiedAt must use YYYY-MM-DD`);
  }
  const verified = new Date(`${capabilities.verifiedAt}T00:00:00Z`);
  if (Number.isNaN(verified.valueOf()) || verified.toISOString().slice(0, 10) !== capabilities.verifiedAt) {
    throw new Error(`${path}.verifiedAt must be a real calendar date`);
  }
  return {
    contextWindowTokens,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    source: capabilities.source as ModelCapabilitySource,
    verifiedAt: capabilities.verifiedAt,
  };
}

function boundedTokenCount(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_CONTEXT_WINDOW_TOKENS) {
    throw new Error(`${path} must be an integer from 1 to ${MAX_CONTEXT_WINDOW_TOKENS}`);
  }
  return value as number;
}

function parseCredential(value: unknown, path: string): ApiCredentialConfig {
  const credential = object(value, path);
  const id = uuid(credential.id, `${path}.id`);
  const label = boundedDisplay(credential.label, `${path}.label`, MAX_LABEL_LENGTH);
  if (credential.source === "project_keychain") {
    exactKeys(credential, ["id", "label", "source"], path);
    return { id, label, source: "project_keychain" };
  }
  if (credential.source === "legacy_clinepass") {
    exactKeys(credential, ["id", "label", "source", "slot"], path);
    if (!Number.isInteger(credential.slot) || (credential.slot as number) < 1 || (credential.slot as number) > MAX_CREDENTIALS) {
      throw new Error(`${path}.slot must be an integer from 1 to ${MAX_CREDENTIALS}`);
    }
    return { id, label, source: "legacy_clinepass", slot: credential.slot as number };
  }
  throw new Error(`${path}.source is not supported`);
}

export function normalizeProviderBaseUrl(value: unknown, path = "baseUrl"): string {
  if (typeof value !== "string") throw new Error(`${path} must be a URL`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${path} must be a valid URL`);
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "localhost";
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    || url.username
    || url.password
    || url.search
    || url.hash
  ) {
    throw new Error(`${path} must use HTTPS (or loopback HTTP) without credentials, query, or fragment`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function migrateLegacyConfig(options: LegacyMigrationOptions = {}): Promise<ProvidersConfig> {
  const providers: ProviderConfig[] = [];
  const codexHome = options.codexHome ?? join(homedir(), ".codex");
  const codexAvailable = options.codexAvailable ?? (async () => {
    try {
      await Promise.all([access(join(codexHome, "auth.json")), access(join(codexHome, "models_cache.json"))]);
      return true;
    } catch {
      return false;
    }
  });
  if (await codexAvailable()) {
    const upstreamModel = compatibleLegacyCodexModel(options.legacyCodexModel) ?? "gpt-5.6-sol";
    const reasoningEffort = compatibleLegacyCodexEffort(options.legacyCodexEffort) ?? "max";
    providers.push({
      id: crypto.randomUUID(),
      name: "Codex Subscription",
      type: "codex_subscription",
      codexHome,
      experimental: { nativeWebSearch: false },
      models: [{ alias: "ccl-gpt-5.6-sol-max", upstreamModel, reasoningEffort }],
    });
  }
  const readLegacy = options.readLegacyClinePassCredential;
  if (readLegacy) {
    const credentials: LegacyClinePassCredentialConfig[] = [];
    for (let slot = 1; slot <= MAX_CREDENTIALS; slot += 1) {
      if (await readLegacy(slot)) {
        credentials.push({
          id: crypto.randomUUID(),
          label: `Legacy key ${slot}`,
          source: "legacy_clinepass",
          slot,
        });
      }
    }
    if (credentials.length > 0) {
      providers.push({
        id: crypto.randomUUID(),
        name: "ClinePass",
        type: "openai_chat_completions",
        baseUrl: normalizeProviderBaseUrl(options.clinePassBaseUrl ?? CLINEPASS_BASE_URL),
        credentials,
        models: [{
          alias: "ccl-kimi-k3",
          upstreamModel: "cline-pass/kimi-k3",
          chatCompatibility: "kimi_preserved_thinking",
        }],
      });
    }
  }
  const firstModel = providers.flatMap((provider) => provider.models)[0];
  return parseProvidersConfig({
    schemaVersion: 1,
    defaultModel: firstModel?.alias ?? null,
    providers,
  });
}

function compatibleLegacyCodexModel(value: string | undefined): "gpt-5.6-sol" | null {
  return value && [
    "ccl-gpt-5.6-sol-max",
    "ccl-gpt-5.6-sol",
    "gpt-5.6-sol",
    "ccl/gpt-5.6-sol",
  ].includes(value) ? "gpt-5.6-sol" : null;
}

function compatibleLegacyCodexEffort(value: string | undefined): "max" | null {
  return value === "max" ? "max" : null;
}

export function resolveProvider(config: ProvidersConfig, value: string): ProviderConfig {
  const byId = config.providers.find((provider) => provider.id === value);
  if (byId) return byId;
  const byName = config.providers.filter((provider) => provider.name === value);
  if (byName.length === 1) return byName[0]!;
  throw new Error(`provider not found: ${value}`);
}

export function configuredAliases(config: ProvidersConfig): string[] {
  return config.providers.flatMap((provider) => provider.models.map((model) => model.alias));
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  optional: readonly string[] = [],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) if (!allowedSet.has(key)) throw new Error(`${path} contains unknown field: ${key}`);
  for (const key of allowed) {
    if (!optional.includes(key) && !Object.hasOwn(value, key)) throw new Error(`${path}.${key} is required`);
  }
}

function uuid(value: unknown, path: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new Error(`${path} must be a UUID`);
  return value;
}

function boundedDisplay(value: unknown, path: string, maximum: number): string {
  if (typeof value !== "string") throw new Error(`${path} must be a string`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(normalized)) {
    throw new Error(`${path} must be non-empty, control-character-free, and at most ${maximum} characters`);
  }
  return normalized;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
