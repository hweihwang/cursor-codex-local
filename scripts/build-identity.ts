import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const BUILD_INPUTS = [
  "src",
  "extension/src",
  "extension/package.json",
  "extension/README.md",
  "scripts/build.ts",
  "scripts/build-identity.ts",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
];

export interface GitIdentity {
  commit: string;
  dirty: boolean;
}

export async function computeBuildId(root: string): Promise<string> {
  const files = (await Promise.all(BUILD_INPUTS.map((path) => collectFiles(join(root, path))))).flat()
    .sort((left, right) => Buffer.compare(
      Buffer.from(relative(root, left), "utf8"),
      Buffer.from(relative(root, right), "utf8"),
    ));
  const hash = createHash("sha256");
  hash.update(`bun:${Bun.version}\0`);
  for (const file of files) {
    hash.update(relative(root, file));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export async function assertSupportedBunVersion(root: string, version = Bun.version): Promise<void> {
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  const packageManager = typeof packageJson.packageManager === "string" ? packageJson.packageManager.match(/^bun@(\d+\.\d+\.\d+)$/) : null;
  const engines = packageJson.engines;
  const engine = engines && typeof engines === "object" && !Array.isArray(engines)
    ? (engines as Record<string, unknown>).bun : null;
  if (!packageManager || engine !== packageManager[1]) {
    throw new Error("package.json packageManager and engines.bun must pin the same Bun x.y.z version");
  }
  if (version !== packageManager[1]) throw new Error(`Bun ${version} is unsupported; this project requires exactly ${engine}`);
}

export async function gitIdentity(root: string): Promise<GitIdentity> {
  const commit = (await git(root, ["rev-parse", "HEAD"])).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Git HEAD is not a full commit hash");
  const dirty = (await git(root, ["status", "--porcelain=v1", "--untracked-files=all"])).trim().length > 0;
  return { commit, dirty };
}

export async function checkSourceRelease(root: string, version = Bun.version): Promise<void> {
  await assertSupportedBunVersion(root, version);
  const origin = (await git(root, ["remote", "get-url", "origin"])).trim();
  if (canonicalRepository(origin) !== "github.com/hweihwang/cursor-codex-local") {
    throw new Error("source releases require origin to be github.com/hweihwang/cursor-codex-local");
  }
  const identity = await gitIdentity(root);
  if (identity.dirty) throw new Error("source releases require a clean Git worktree");
  const trackedArtifacts = (await git(root, ["ls-files", "dist", "*.vsix"])).trim();
  if (trackedArtifacts) throw new Error(`source releases must not contain built artifacts: ${trackedArtifacts.split("\n").join(", ")}`);
}

async function collectFiles(path: string): Promise<string[]> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`build input must not be a symlink: ${path}`);
  if (info.isFile()) return [path];
  if (!info.isDirectory()) return [];
  const entries = await readdir(path);
  return (await Promise.all(entries.map((entry) => collectFiles(join(path, entry))))).flat();
}

async function git(root: string, args: string[]): Promise<string> {
  const child = Bun.spawn(["/usr/bin/git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr.trim() || `exit ${exitCode}`}`);
  return stdout;
}

function canonicalRepository(value: string): string | null {
  const normalized = value.trim().replace(/^git@github\.com:/, "https://github.com/").replace(/\.git$/, "");
  try {
    const url = new URL(normalized);
    return url.hostname.toLowerCase() === "github.com"
      ? `${url.hostname.toLowerCase()}${url.pathname}`.replace(/^github\.com\//, "github.com/")
      : null;
  } catch {
    return null;
  }
}
