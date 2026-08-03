import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { clinePassKeychainServices } from "./clinepass.ts";
import { restartProxy } from "./commands.ts";
import { inspectCursorConfiguration, type CursorConfigurationStatus } from "./cursor-api-mode.ts";
import { ProviderControls, type AddProviderInput, type MutationOutcome } from "./provider-controls.ts";
import { MODEL_CAPABILITY_SOURCES, type ModelCapabilities, type ModelCapabilitySource } from "./provider-config.ts";
import { runtimeSnapshotForConfig, unavailableProviderSummaries } from "./runtime.ts";
import { ProxyKeyStore } from "./security/keychain.ts";

const MAX_CREDENTIAL_BYTES = 64 * 1024;

export function defaultProviderControls(): ProviderControls {
  return new ProviderControls({
    restart: restartProxy,
    migration: {
      readLegacyClinePassCredential: async (slot) => {
        const service = clinePassKeychainServices()[slot - 1];
        return service ? new ProxyKeyStore({ service }).get() : null;
      },
    },
  });
}

export interface ProviderCommandDependencies {
  readSecret?: (prompt: string) => Promise<string>;
  inspectCursorConfiguration?: typeof inspectCursorConfiguration;
}

export async function runProviderCommand(
  args: string[],
  controls = defaultProviderControls(),
  dependencies: ProviderCommandDependencies = {},
): Promise<void> {
  const secretReader = dependencies.readSecret ?? readSecret;
  const [group, action] = args;
  if (group === "provider") return providerCommand(action, args.slice(2), controls, secretReader);
  if (group === "credential") return credentialCommand(action, args.slice(2), controls, secretReader);
  if (group === "model") return modelCommand(action, args.slice(2), controls);
  if (group === "default") return defaultCommand(action, args.slice(2), controls);
  if (group === "status") return statusCommand(
    args.slice(1),
    controls,
    dependencies.inspectCursorConfiguration ?? inspectCursorConfiguration,
  );
  throw new Error(`unknown control command: ${group ?? ""}`);
}

async function providerCommand(
  action: string | undefined,
  args: string[],
  controls: ProviderControls,
  secretReader: (prompt: string) => Promise<string>,
): Promise<void> {
  if (action === "list") {
    const { positional, flags } = parseArguments(args, new Set(), new Set(["--json"]));
    if (positional.length) throw new Error("usage: cursor-codex-local provider list [--json]");
    const providers = await controls.listProviders();
    if (flags.has("--json")) process.stdout.write(`${JSON.stringify({ providers })}\n`);
    else for (const provider of providers) {
      process.stdout.write(`${provider.id}\t${provider.name}\t${provider.type}\t${provider.models.length} model${provider.models.length === 1 ? "" : "s"}\n`);
    }
    return;
  }
  if (action === "add") {
    rejectSecretFlags(args);
    const { positional, values, flags } = parseArguments(args, new Set([
      "--type", "--name", "--base-url", "--codex-home", "--alias", "--upstream-model",
      "--reasoning-effort", "--chat-compatibility", "--credential-label", "--context-window", "--max-output",
      "--capability-source", "--verified-at",
    ]), new Set(["--native-web-search", "--cursor-max-mode"]));
    if (positional.length) throw new Error("provider add accepts flags only");
    const type = await required(values.get("--type"), "Provider type");
    const name = await required(values.get("--name"), "Provider name");
    const alias = await required(values.get("--alias"), "Public model alias");
    const upstreamModel = await required(values.get("--upstream-model"), "Upstream model");
    let input: AddProviderInput;
    if (type === "codex_subscription") {
      for (const option of ["--base-url", "--chat-compatibility", "--credential-label"]) {
        if (values.has(option)) throw new Error(`${option} is not valid for Codex subscription providers`);
      }
      input = {
        type,
        name,
        codexHome: await required(values.get("--codex-home"), "Codex home", `${process.env.HOME ?? ""}/.codex`),
        alias,
        upstreamModel,
        ...(values.get("--reasoning-effort") ? { reasoningEffort: values.get("--reasoning-effort")! } : {}),
        nativeWebSearch: flags.has("--native-web-search"),
        ...modelMetadataFlags(values, flags),
      };
    } else if (type === "openai_responses" || type === "openai_chat_completions") {
      if (values.has("--codex-home") || values.has("--reasoning-effort") || flags.has("--native-web-search")) {
        throw new Error("--codex-home, --reasoning-effort, and --native-web-search are valid only for Codex subscription providers");
      }
      const compatibility = values.get("--chat-compatibility");
      if (compatibility !== undefined && compatibility !== "kimi_preserved_thinking") {
        throw new Error("--chat-compatibility must be kimi_preserved_thinking");
      }
      if (type === "openai_responses" && compatibility) throw new Error("--chat-compatibility is valid only for Chat Completions providers");
      input = {
        type,
        name,
        baseUrl: values.get("--base-url") ?? "https://api.openai.com/v1",
        credentialLabel: await required(values.get("--credential-label"), "Credential label", "Primary"),
        credentialSecret: await secretReader("API credential: "),
        alias,
        upstreamModel,
        ...(compatibility ? { chatCompatibility: compatibility } : {}),
        ...modelMetadataFlags(values, flags),
      };
    } else {
      throw new Error("--type must be codex_subscription, openai_responses, or openai_chat_completions");
    }
    const result = await controls.addProvider(input);
    process.stdout.write(`Added provider ${result.provider.name} (${result.provider.id}). ${formatOutcome(result.outcome)}\n`);
    return;
  }
  if (action === "edit") {
    const { positional, values, flags } = parseArguments(args, new Set(["--name", "--base-url", "--codex-home"]), new Set([
      "--native-web-search", "--no-native-web-search",
    ]));
    if (positional.length !== 1) throw new Error("usage: cursor-codex-local provider edit <provider> [flags]");
    if (flags.has("--native-web-search") && flags.has("--no-native-web-search")) throw new Error("native-search flags conflict");
    const result = await controls.editProvider(positional[0]!, {
      ...(values.get("--name") ? { name: values.get("--name")! } : {}),
      ...(values.get("--base-url") ? { baseUrl: values.get("--base-url")! } : {}),
      ...(values.get("--codex-home") ? { codexHome: values.get("--codex-home")! } : {}),
      ...(flags.has("--native-web-search") ? { nativeWebSearch: true }
        : flags.has("--no-native-web-search") ? { nativeWebSearch: false } : {}),
    });
    process.stdout.write(`Updated provider ${result.provider.name}. ${formatOutcome(result.outcome)}\n`);
    return;
  }
  if (action === "remove") {
    const { positional, values } = parseArguments(args, new Set(["--replacement-default"]), new Set());
    if (positional.length !== 1) throw new Error("usage: cursor-codex-local provider remove <provider> [--replacement-default <alias>]");
    const outcome = await controls.removeProvider(positional[0]!, values.get("--replacement-default"));
    process.stdout.write(`Removed provider. ${formatOutcome(outcome)}\n`);
    return;
  }
  if (action === "test") {
    const { positional, flags } = parseArguments(args, new Set(), new Set(["--json"]));
    if (positional.length !== 1) throw new Error("usage: cursor-codex-local provider test <provider> [--json]");
    const result = await controls.testProvider(positional[0]!);
    if (flags.has("--json")) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stdout.write(`${result.ok ? "Ready" : result.limitation ? "Limited" : "Unready"}: ${result.message}${result.discoveredModels === null ? "" : ` (${result.discoveredModels} models)`}\n`);
    if (!result.ok && !result.limitation) process.exitCode = 1;
    return;
  }
  throw new Error("usage: cursor-codex-local provider add|list|edit|remove|test");
}

async function credentialCommand(
  action: string | undefined,
  args: string[],
  controls: ProviderControls,
  secretReader: (prompt: string) => Promise<string>,
): Promise<void> {
  if (action === "set") {
    rejectSecretFlags(args);
    const { positional, values } = parseArguments(args, new Set(["--label"]), new Set());
    if (positional.length < 1 || positional.length > 2) {
      throw new Error("usage: cursor-codex-local credential set <provider> [<credential-id>] [--label <label>]");
    }
    const result = await controls.setCredential(positional[0]!, {
      ...(positional[1] ? { credentialId: positional[1] } : {}),
      ...(values.get("--label") ? { label: values.get("--label")! } : {}),
      secret: await secretReader("API credential: "),
    });
    process.stdout.write(`Stored credential ${result.credentialId}. ${formatOutcome(result.outcome)}\n`);
    return;
  }
  if (action === "remove") {
    const { positional } = parseArguments(args, new Set(), new Set());
    if (positional.length !== 2) throw new Error("usage: cursor-codex-local credential remove <provider> <credential-id>");
    const outcome = await controls.removeCredential(positional[0]!, positional[1]!);
    process.stdout.write(`Removed credential. ${formatOutcome(outcome)}\n`);
    return;
  }
  throw new Error("usage: cursor-codex-local credential set|remove");
}

async function modelCommand(action: string | undefined, args: string[], controls: ProviderControls): Promise<void> {
  if (action === "add") {
    const { positional, values, flags } = parseArguments(args, new Set([
      "--alias", "--upstream-model", "--reasoning-effort", "--chat-compatibility", "--context-window", "--max-output",
      "--capability-source", "--verified-at",
    ]), new Set(["--cursor-max-mode"]));
    if (positional.length !== 1) throw new Error("usage: cursor-codex-local model add <provider> [flags]");
    const compatibility = values.get("--chat-compatibility");
    if (compatibility !== undefined && compatibility !== "kimi_preserved_thinking") {
      throw new Error("--chat-compatibility must be kimi_preserved_thinking");
    }
    const result = await controls.addModel(positional[0]!, {
      alias: await required(values.get("--alias"), "Public model alias"),
      upstreamModel: await required(values.get("--upstream-model"), "Upstream model"),
      ...(values.get("--reasoning-effort") ? { reasoningEffort: values.get("--reasoning-effort")! } : {}),
      ...(compatibility ? { chatCompatibility: compatibility } : {}),
      ...modelMetadataFlags(values, flags),
    });
    process.stdout.write(`Added model ${result.alias}. ${formatOutcome(result.outcome)}\n`);
    return;
  }
  if (action === "edit") {
    const { positional, values, flags } = parseArguments(args, new Set([
      "--context-window", "--max-output", "--capability-source", "--verified-at",
    ]), new Set(["--cursor-max-mode", "--no-cursor-max-mode", "--clear-capabilities"]));
    if (positional.length !== 1) throw new Error("usage: cursor-codex-local model edit <alias> [capability flags]");
    if (flags.has("--cursor-max-mode") && flags.has("--no-cursor-max-mode")) throw new Error("Cursor Max Mode flags conflict");
    if (flags.has("--clear-capabilities") && values.size > 0) {
      throw new Error("--clear-capabilities conflicts with capability values");
    }
    const metadata = flags.has("--clear-capabilities")
      ? { capabilities: null, cursorMaxMode: false }
      : {
        ...modelMetadataFlags(values, flags),
        ...(flags.has("--no-cursor-max-mode") ? { cursorMaxMode: false } : {}),
      };
    const result = await controls.editModel(positional[0]!, metadata);
    process.stdout.write(`Updated model ${result.alias}. ${formatOutcome(result.outcome)}\n`);
    return;
  }
  if (action === "remove") {
    const { positional, values } = parseArguments(args, new Set(["--replacement-default"]), new Set());
    if (positional.length !== 1) throw new Error("usage: cursor-codex-local model remove <alias> [--replacement-default <alias>]");
    const outcome = await controls.removeModel(positional[0]!, values.get("--replacement-default"));
    process.stdout.write(`Removed model ${positional[0]}. ${formatOutcome(outcome)}\n`);
    return;
  }
  throw new Error("usage: cursor-codex-local model add|edit|remove");
}

async function defaultCommand(action: string | undefined, args: string[], controls: ProviderControls): Promise<void> {
  if (action !== "set" || args.length !== 1) throw new Error("usage: cursor-codex-local default set <alias>");
  const outcome = await controls.setDefault(args[0]!);
  process.stdout.write(`Default model set to ${args[0]}. ${formatOutcome(outcome)}\n`);
}

async function statusCommand(
  args: string[],
  controls: ProviderControls,
  inspectCursor: typeof inspectCursorConfiguration,
): Promise<void> {
  const { positional, flags } = parseArguments(args, new Set(), new Set(["--json"]));
  if (positional.length) throw new Error("usage: cursor-codex-local status [--json]");
  const [config, rawRuntime] = await Promise.all([controls.config(), controls.runtime()]);
  const runtime = runtimeSnapshotForConfig(config, rawRuntime);
  const cursor = await inspectCursor(config, runtime).catch((error) => unavailableCursorStatus(error));
  const defaultProvider = runtime?.providers?.find((provider) => provider.aliases.includes(config.defaultModel ?? ""));
  const endToEndReady = runtime?.status === "ready"
    && runtime.customApiMode
    && defaultProvider?.ready === true
    && cursor.synchronized;
  const status = {
    schemaVersion: 1,
    daemon: runtime ? {
      buildId: runtime.buildId,
      pid: runtime.pid,
      status: runtime.status,
      port: runtime.port,
      tunnelUrl: runtime.tunnelUrl,
      lastSeenAt: runtime.lastSeenAt,
      lastError: runtime.lastError,
      inFlightRequests: runtime.inFlightRequests ?? 0,
    } : null,
    defaultModel: config.defaultModel,
    cursor,
    endToEndReady,
    providers: runtime?.providers ?? unavailableProviderSummaries(
      config,
      "daemon_unavailable",
      "daemon runtime is unavailable or stale",
    ),
  };
  if (flags.has("--json")) process.stdout.write(`${JSON.stringify(status)}\n`);
  else {
    process.stdout.write(
      `Daemon: ${status.daemon?.status ?? "not running"}\n` +
      `Default model: ${status.defaultModel ?? "none"}\n` +
      `Cursor: ${status.cursor.synchronized ? "synchronized" : status.cursor.available ? "needs apply" : "unavailable"}` +
      `${status.cursor.reason ? ` (${status.cursor.reason})` : ""}\n` +
      `End-to-end: ${status.endToEndReady ? "ready" : "not ready"}\n`,
    );
    if (status.cursor.available && !status.cursor.synchronized) {
      process.stdout.write(`Cursor URL: ${status.cursor.configuredBaseUrl ?? "none"}\nExpected URL: ${status.cursor.expectedBaseUrl ?? "none"}\n`);
    }
    for (const provider of status.providers) process.stdout.write(`${provider.ready ? "ready" : "unready"}\t${provider.name}\t${provider.type}${provider.reason ? `\t${provider.reason}` : ""}\n`);
  }
}

function unavailableCursorStatus(error: unknown): CursorConfigurationStatus {
  return {
    available: false,
    synchronized: false,
    reason: `Cursor configuration inspection failed: ${error instanceof Error ? error.message : String(error)}`,
    expectedBaseUrl: null,
    configuredBaseUrl: null,
    useOpenAIKey: null,
    missingModels: [],
    defaultModel: null,
    defaultSelected: false,
    configuredMaxMode: null,
    expectedMaxMode: false,
  };
}

function parseArguments(
  args: string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
): { positional: string[]; values: Map<string, string>; flags: Set<string> } {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }
    if (values.has(argument) || flags.has(argument)) throw new Error(`duplicate option: ${argument}`);
    if (booleanFlags.has(argument)) {
      flags.add(argument);
      continue;
    }
    if (!valueFlags.has(argument)) throw new Error(`unknown option: ${argument}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${argument} requires a value`);
    values.set(argument, value);
    index += 1;
  }
  return { positional, values, flags };
}

function rejectSecretFlags(args: readonly string[]): void {
  if (args.some((argument) => argument === "--secret" || argument === "--key" || argument.startsWith("--secret=") || argument.startsWith("--key="))) {
    throw new Error("credentials must be supplied through hidden TTY input or stdin, never command arguments");
  }
}

function modelMetadataFlags(
  values: ReadonlyMap<string, string>,
  flags: ReadonlySet<string>,
): { capabilities?: ModelCapabilities; cursorMaxMode?: boolean } {
  const context = values.get("--context-window");
  const maxOutput = values.get("--max-output");
  const sourceValue = values.get("--capability-source");
  const verifiedAt = values.get("--verified-at");
  if (!context && (maxOutput || sourceValue || verifiedAt)) throw new Error("--context-window is required with capability metadata");
  let capabilities: ModelCapabilities | undefined;
  if (context) {
    const source = (sourceValue ?? "operator_override") as ModelCapabilitySource;
    if (!MODEL_CAPABILITY_SOURCES.includes(source)) {
      throw new Error(`--capability-source must be ${MODEL_CAPABILITY_SOURCES.join(", ")}`);
    }
    capabilities = {
      contextWindowTokens: positiveInteger(context, "--context-window"),
      ...(maxOutput ? { maxOutputTokens: positiveInteger(maxOutput, "--max-output") } : {}),
      source,
      verifiedAt: verifiedAt ?? new Date().toISOString().slice(0, 10),
    };
  }
  return {
    ...(capabilities ? { capabilities } : {}),
    ...(flags.has("--cursor-max-mode") ? { cursorMaxMode: true } : {}),
  };
}

function positiveInteger(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${flag} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${flag} must be a positive integer`);
  return parsed;
}

async function required(value: string | undefined, label: string, fallback?: string): Promise<string> {
  if (value) return value;
  if (!stdin.isTTY || !stdout.isTTY) {
    if (fallback) return fallback;
    throw new Error(`${label} is required when stdin is not interactive`);
  }
  const readline = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await readline.question(`${label}${fallback ? ` [${fallback}]` : ""}: `)).trim();
    if (answer) return answer;
    if (fallback) return fallback;
    throw new Error(`${label} is required`);
  } finally {
    readline.close();
  }
}

async function readSecret(prompt: string): Promise<string> {
  if (!stdin.isTTY) {
    return readSecretStdin(stdin);
  }
  stdout.write(prompt);
  const disable = Bun.spawn(["/bin/stty", "-echo"], { stdin: "inherit", stdout: "ignore", stderr: "ignore" });
  if (await disable.exited !== 0) throw new Error("could not disable terminal echo for credential input");
  try {
    const secret = await readSecretLine(stdin);
    stdout.write("\n");
    if (!secret) throw new Error("credential input was empty");
    return secret;
  } finally {
    const enable = Bun.spawn(["/bin/stty", "echo"], { stdin: "inherit", stdout: "ignore", stderr: "ignore" });
    await enable.exited;
  }
}

export async function readSecretStdin(input: AsyncIterable<string | Buffer | Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > MAX_CREDENTIAL_BYTES) throw new Error("credential stdin is too large");
    chunks.push(bytes);
  }
  const secret = Buffer.concat(chunks).toString("utf8").trim();
  if (!secret) throw new Error("credential stdin was empty");
  return secret;
}

export function readSecretLine(input: NodeJS.ReadStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = "";
    let bytes = 0;
    const cleanup = () => {
      input.removeListener("data", onData);
      input.removeListener("error", onError);
      input.removeListener("end", onEnd);
    };
    const finish = () => {
      cleanup();
      resolve(value.replace(/[\r\n]+$/, ""));
    };
    const onData = (chunk: string | Buffer) => {
      const text = String(chunk);
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_CREDENTIAL_BYTES) {
        cleanup();
        reject(new Error("credential input is too large"));
        return;
      }
      value += text;
      const newline = value.search(/[\r\n]/);
      if (newline < 0) return;
      value = value.slice(0, newline);
      finish();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onEnd = () => finish();
    input.on("data", onData);
    input.once("error", onError);
    input.once("end", onEnd);
    input.resume();
  });
}

function formatOutcome(outcome: MutationOutcome): string {
  const warning = outcome.inFlightRequests > 0
    ? ` Warning: ${outcome.inFlightRequests} request${outcome.inFlightRequests === 1 ? " was" : "s were"} active when restart began and received the bounded drain window.`
    : "";
  const restart = outcome.restart === "restarted" ? "The managed daemon restarted."
    : outcome.restart === "stopped" ? "A manual daemon was stopped; start it again."
      : "No daemon was running.";
  return `${restart}${warning} Configuration changes clear provider continuity state.`;
}
