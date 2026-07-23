import { access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { APP_DIR } from "./constants.ts";
import { CodexAuth } from "./auth/codex-auth.ts";
import { ensurePrivateDir } from "./fs.ts";
import { installationId } from "./installation.ts";
import { loadModels, modelVariants } from "./models.ts";
import { writeCustomApiMode } from "./runtime.ts";
import { ProxyKeyStore } from "./security/keychain.ts";

async function executable(path: string): Promise<boolean> {
  try { await access(path, fsConstants.X_OK); return true; } catch { return false; }
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

export async function findCursorCli(): Promise<string | null> {
  const candidates = [
    process.env.CURSOR_CLI,
    "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
    join(homedir(), "Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
  ].filter((value): value is string => !!value);
  for (const candidate of candidates) if (await executable(candidate)) return candidate;
  return null;
}

export async function findCloudflared(): Promise<string | null> {
  const candidates = [process.env.CLOUDFLARED, "/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"]
    .filter((value): value is string => !!value);
  for (const candidate of candidates) if (await executable(candidate)) return candidate;
  return null;
}

export async function runSetup(): Promise<void> {
  if (process.platform !== "darwin") throw new Error("cursor-codex-local currently supports macOS only");
  await ensurePrivateDir(APP_DIR);
  const auth = new CodexAuth();
  const snapshot = await auth.snapshot();
  const key = await new ProxyKeyStore().getOrCreate();
  await installationId();
  const cloudflared = await findCloudflared();
  if (!cloudflared) throw new Error("cloudflared was not found; install it with `brew install cloudflared`");
  const cursor = await findCursorCli();
  if (!cursor) throw new Error("Cursor CLI was not found; install Cursor in /Applications");
  const vsixCandidates = [
    join(dirname(process.execPath), "cursor-codex-local-helper.vsix"),
    join(import.meta.dir, "..", "dist", "cursor-codex-local-helper.vsix"),
  ];
  const vsix = (await Promise.all(vsixCandidates.map(async (path) => await exists(path) ? path : null))).find(Boolean);
  if (!vsix) throw new Error("Cursor helper VSIX was not found; run `bun run build` first");
  const install = Bun.spawn([cursor, "--install-extension", vsix, "--force"], { stdout: "inherit", stderr: "inherit" });
  if (await install.exited !== 0) throw new Error("Cursor helper installation failed");
  process.stdout.write(
    `Setup complete.\n` +
    `Codex account: ${mask(snapshot.accountId)}\n` +
    `Proxy key: ${key.created ? "created" : "already present"} in macOS Keychain\n` +
    `cloudflared: ${cloudflared}\n` +
    `Run: cursor-codex-local\n`,
  );
}

export async function copyProxyKey(): Promise<void> {
  const key = await new ProxyKeyStore().get();
  if (!key) throw new Error("proxy key does not exist; run `cursor-codex-local setup`");
  const clipboard = Bun.spawn(["/usr/bin/pbcopy"], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  clipboard.stdin.write(key);
  clipboard.stdin.end();
  if (await clipboard.exited !== 0) throw new Error("could not copy the proxy key");
  process.stdout.write("Proxy key copied to the clipboard.\n");
}

export async function printModels(): Promise<void> {
  for (const variant of modelVariants(await loadModels())) {
    process.stdout.write(`${variant.publicId}\t${variant.displayName}\n`);
  }
}

export async function setMode(mode: "local" | "builtins"): Promise<void> {
  await writeCustomApiMode(mode === "local");
  process.stdout.write(mode === "local" ? "Cursor custom API mode enabled.\n" : "Cursor built-in model mode enabled.\n");
}

function mask(value: string): string {
  return value.length <= 8 ? "********" : `${value.slice(0, 4)}…${value.slice(-4)}`;
}
