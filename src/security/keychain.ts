import { randomBytes, timingSafeEqual } from "node:crypto";
import { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE, PROVIDER_CREDENTIAL_KEYCHAIN_SERVICE } from "../constants.ts";
import { AppError } from "../errors.ts";

export type CommandRunner = (command: string, args: string[], stdin?: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface ProxyKeyStoreOptions {
  runner?: CommandRunner;
  service?: string;
  account?: string;
  keychain?: string;
}

export interface ProviderCredentialStoreOptions {
  runner?: CommandRunner;
  keychain?: string;
}

async function run(command: string, args: string[], stdin?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = Bun.spawn([command, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  if (stdin !== undefined) process.stdin.write(stdin);
  process.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

export class ProxyKeyStore {
  private readonly runner: CommandRunner;
  private readonly service: string;
  private readonly account: string;
  private readonly keychain: string | undefined;

  constructor(options: ProxyKeyStoreOptions | CommandRunner = {}) {
    const normalized = typeof options === "function" ? { runner: options } : options;
    this.runner = normalized.runner ?? run;
    this.service = normalized.service ?? KEYCHAIN_SERVICE;
    this.account = normalized.account ?? KEYCHAIN_ACCOUNT;
    this.keychain = normalized.keychain;
  }

  async get(): Promise<string | null> {
    const args = ["find-generic-password", "-w", "-s", this.service, "-a", this.account];
    if (this.keychain) args.push(this.keychain);
    const result = await this.runner("/usr/bin/security", args);
    if (result.exitCode === 44) return null;
    if (result.exitCode !== 0) throw keychainError("read", result);
    const key = result.stdout.trim();
    return key || null;
  }

  async getOrCreate(): Promise<{ key: string; created: boolean }> {
    const existing = await this.get();
    if (existing) return { key: existing, created: false };
    const key = randomBytes(32).toString("base64url");
    await this.store(key, "store");
    return { key, created: true };
  }

  async rotate(): Promise<string> {
    const key = randomBytes(32).toString("base64url");
    await this.store(key, "rotate");
    return key;
  }

  async delete(): Promise<boolean> {
    const args = ["delete-generic-password", "-s", this.service, "-a", this.account];
    if (this.keychain) args.push(this.keychain);
    const result = await this.runner("/usr/bin/security", args);
    if (result.exitCode === 44) return false;
    if (result.exitCode !== 0) throw keychainError("delete", result);
    if (await this.get() !== null) throw new AppError("Could not verify deletion of the proxy key from macOS Keychain");
    return true;
  }

  private async store(key: string, operation: "store" | "rotate"): Promise<void> {
    const command = [
      "add-generic-password",
      "-U",
      "-s", interactiveArgument(this.service),
      "-a", interactiveArgument(this.account),
      "-w", interactiveArgument(key),
      ...(this.keychain ? [interactiveArgument(this.keychain)] : []),
    ].join(" ");
    const result = await this.runner("/usr/bin/security", ["-i"], `${command}\n`);
    if (result.exitCode !== 0) throw keychainError(operation, result, false);
    if (await this.get() !== key) throw new AppError("Could not verify the proxy key in macOS Keychain");
  }
}

export class ProviderCredentialStore {
  private readonly runner: CommandRunner;
  private readonly keychain: string | undefined;

  constructor(options: ProviderCredentialStoreOptions = {}) {
    this.runner = options.runner ?? run;
    this.keychain = options.keychain;
  }

  async get(providerId: string, credentialId: string): Promise<string | null> {
    const account = providerCredentialAccount(providerId, credentialId);
    const args = ["find-generic-password", "-w", "-s", PROVIDER_CREDENTIAL_KEYCHAIN_SERVICE, "-a", account];
    if (this.keychain) args.push(this.keychain);
    const result = await this.runner("/usr/bin/security", args);
    if (result.exitCode === 44) return null;
    if (result.exitCode !== 0) throw providerKeychainError("read", result);
    return result.stdout.trim() || null;
  }

  async set(providerId: string, credentialId: string, secret: string): Promise<void> {
    if (!secret || /[\0\r\n]/.test(secret)) throw new AppError("Provider credential must be a non-empty single-line value");
    const account = providerCredentialAccount(providerId, credentialId);
    const command = [
      "add-generic-password",
      "-U",
      "-s", interactiveArgument(PROVIDER_CREDENTIAL_KEYCHAIN_SERVICE),
      "-a", interactiveArgument(account),
      "-w", interactiveArgument(secret),
      ...(this.keychain ? [interactiveArgument(this.keychain)] : []),
    ].join(" ");
    const result = await this.runner("/usr/bin/security", ["-i"], `${command}\n`);
    if (result.exitCode !== 0) throw providerKeychainError("store", result, false);
    if (await this.get(providerId, credentialId) !== secret) {
      throw new AppError("Could not verify the provider credential in macOS Keychain");
    }
  }

  async delete(providerId: string, credentialId: string): Promise<boolean> {
    const account = providerCredentialAccount(providerId, credentialId);
    const args = ["delete-generic-password", "-s", PROVIDER_CREDENTIAL_KEYCHAIN_SERVICE, "-a", account];
    if (this.keychain) args.push(this.keychain);
    const result = await this.runner("/usr/bin/security", args);
    if (result.exitCode === 44) return false;
    if (result.exitCode !== 0) throw providerKeychainError("delete", result);
    if (await this.get(providerId, credentialId) !== null) {
      throw new AppError("Could not verify deletion of the provider credential from macOS Keychain");
    }
    return true;
  }
}

export function providerCredentialAccount(providerId: string, credentialId: string): string {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuid.test(providerId) || !uuid.test(credentialId)) throw new AppError("Invalid provider credential identifier");
  return `${providerId}:${credentialId}`;
}

function interactiveArgument(value: string): string {
  if (/[\0\r\n]/.test(value)) throw new AppError("Invalid macOS Keychain item identifier");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function validBearer(request: Request, expected: string): boolean {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  if (!match) return false;
  const supplied = match[1]!;
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

function keychainError(
  operation: "read" | "store" | "rotate" | "delete",
  result: { exitCode: number; stderr: string },
  includeDetail = true,
): AppError {
  const action = operation === "read" ? "read"
    : operation === "delete" ? "delete"
    : operation === "rotate" ? "rotate"
    : "store";
  const detail = includeDetail ? result.stderr.trim().replaceAll(/\s+/g, " ").slice(0, 256) : "";
  return new AppError(
    `Could not ${action} the proxy key ${operation === "delete" ? "from" : "in"} macOS Keychain (security exited ${result.exitCode}${detail ? `: ${detail}` : ""})`,
  );
}

function providerKeychainError(
  operation: "read" | "store" | "delete",
  result: { exitCode: number; stderr: string },
  includeDetail = true,
): AppError {
  const detail = includeDetail ? result.stderr.trim().replaceAll(/\s+/g, " ").slice(0, 256) : "";
  return new AppError(
    `Could not ${operation} the provider credential ${operation === "delete" ? "from" : "in"} macOS Keychain `
    + `(security exited ${result.exitCode}${detail ? `: ${detail}` : ""})`,
  );
}
