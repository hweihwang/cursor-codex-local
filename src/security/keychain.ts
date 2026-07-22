import { randomBytes, timingSafeEqual } from "node:crypto";
import { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE } from "../constants.ts";
import { AppError } from "../errors.ts";

export type CommandRunner = (command: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

async function run(command: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

export class ProxyKeyStore {
  constructor(private readonly runner: CommandRunner = run) {}

  async get(): Promise<string | null> {
    const result = await this.runner("/usr/bin/security", [
      "find-generic-password", "-w", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT,
    ]);
    if (result.exitCode === 44) return null;
    if (result.exitCode !== 0) throw new AppError("Could not read the proxy key from macOS Keychain");
    const key = result.stdout.trim();
    return key || null;
  }

  async getOrCreate(): Promise<{ key: string; created: boolean }> {
    const existing = await this.get();
    if (existing) return { key: existing, created: false };
    const key = randomBytes(32).toString("base64url");
    const result = await this.runner("/usr/bin/security", [
      "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", key,
    ]);
    if (result.exitCode !== 0) throw new AppError("Could not store the proxy key in macOS Keychain");
    return { key, created: true };
  }
}

export function validBearer(request: Request, expected: string): boolean {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return false;
  const supplied = authorization.slice(7);
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}
