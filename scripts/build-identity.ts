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
];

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

async function collectFiles(path: string): Promise<string[]> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`build input must not be a symlink: ${path}`);
  if (info.isFile()) return [path];
  if (!info.isDirectory()) return [];
  const entries = await readdir(path);
  return (await Promise.all(entries.map((entry) => collectFiles(join(path, entry))))).flat();
}
