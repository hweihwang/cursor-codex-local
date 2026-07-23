import { randomBytes, timingSafeEqual } from "node:crypto";
import { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE } from "../constants.ts";
import { AppError } from "../errors.ts";

export type CommandRunner = (command: string, args: string[], stdin?: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface ProxyKeyStoreOptions {
  runner?: CommandRunner;
  service?: string;
  account?: string;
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
    if (result.exitCode !== 0) throw new AppError("Could not read the proxy key from macOS Keychain");
    const key = result.stdout.trim();
    return key || null;
  }

  async getOrCreate(): Promise<{ key: string; created: boolean }> {
    const existing = await this.get();
    if (existing) return { key: existing, created: false };
    const key = randomBytes(32).toString("base64url");
    const command = [
      "add-generic-password",
      "-U",
      "-s", interactiveArgument(this.service),
      "-a", interactiveArgument(this.account),
      "-w", interactiveArgument(key),
      ...(this.keychain ? [interactiveArgument(this.keychain)] : []),
    ].join(" ");
    const result = await this.runner("/usr/bin/security", ["-i"], `${command}\n`);
    if (result.exitCode !== 0) throw new AppError("Could not store the proxy key in macOS Keychain");
    if (await this.get() !== key) throw new AppError("Could not verify the proxy key in macOS Keychain");
    return { key, created: true };
  }
}

function interactiveArgument(value: string): string {
  if (/[\0\r\n]/.test(value)) throw new AppError("Invalid macOS Keychain item identifier");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function validBearer(request: Request, expected: string): boolean {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return false;
  const supplied = authorization.slice(7);
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}
