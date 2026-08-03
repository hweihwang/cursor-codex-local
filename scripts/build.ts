import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BuildManifest } from "../src/build-id.ts";
import { LIFECYCLE_LOCK_PATH } from "../src/constants.ts";
import { acquireProcessLock } from "../src/process-lock.ts";
import { assertSupportedBunVersion, checkSourceRelease, computeBuildId, gitIdentity } from "./build-identity.ts";

export interface BuildArtifactsOptions {
  lock?: boolean;
}

export async function buildArtifacts(
  root = join(import.meta.dir, ".."),
  options: BuildArtifactsOptions = {},
): Promise<void> {
  const release = options.lock === false ? null : await acquireProcessLock(LIFECYCLE_LOCK_PATH);
  try {
    await buildArtifactsUnlocked(root);
  } finally {
    await release?.();
  }
}

async function buildArtifactsUnlocked(root: string): Promise<void> {
  await assertSupportedBunVersion(root);
  if (process.platform !== "darwin" || (process.arch !== "arm64" && process.arch !== "x64")) {
    throw new Error("local artifacts must be built on macOS arm64 or x64");
  }
  const dist = join(root, "dist");
  const output = join(dirname(root), `.cursor-codex-local-dist-${process.pid}-${crypto.randomUUID()}`);
  const stage = join(output, "vsix");
  const sourceIdentity = await gitIdentity(root);
  const buildId = await computeBuildId(root);
  await mkdir(output, { recursive: true });

  try {
    const cli = Bun.spawn([
      process.execPath,
      "build",
      "--compile",
      "--define",
      `__CCL_BUILD_ID__=${JSON.stringify(buildId)}`,
      join(root, "src/main.ts"),
      "--outfile",
      join(output, "cursor-codex-local"),
    ], { cwd: root, stdout: "inherit", stderr: "inherit" });
    if (await cli.exited !== 0) throw new Error("CLI build failed");
    // Bun appends the embedded program after the linker signature is created.
    // Re-sign the final bytes so macOS AMFI does not kill the executable on first page-in.
    if (process.platform === "darwin") {
      const sign = Bun.spawn([
        "/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none",
        join(output, "cursor-codex-local"),
      ], { stdout: "inherit", stderr: "inherit" });
      if (await sign.exited !== 0) throw new Error("CLI ad-hoc signing failed");
    }

    const extensionOut = join(stage, "extension");
    await mkdir(extensionOut, { recursive: true });
    const extension = await Bun.build({
      entrypoints: [join(root, "extension/src/extension.ts")],
      outdir: extensionOut,
      target: "node",
      external: ["vscode"],
      naming: "extension.js",
      minify: true,
      define: { __CCL_BUILD_ID__: JSON.stringify(buildId) },
    });
    if (!extension.success) throw new Error(`extension build failed: ${extension.logs.join("\n")}`);
    const extensionPackage = JSON.parse(await readFile(join(root, "extension/package.json"), "utf8")) as Record<string, unknown>;
    const extensionVersion = typeof extensionPackage.version === "string" ? extensionPackage.version : null;
    if (!extensionVersion) throw new Error("extension package version is missing");
    const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Record<string, unknown>;
    if (extensionVersion !== packageJson.version) throw new Error("root and extension package versions must match");
    extensionPackage.cursorCodexLocalBuildId = buildId;
    await writeFile(join(extensionOut, "package.json"), `${JSON.stringify(extensionPackage, null, 2)}\n`);
    await cp(join(root, "extension/README.md"), join(extensionOut, "README.md"));
    await cp(join(root, "LICENSE"), join(extensionOut, "LICENSE"));
    await cp(join(root, "THIRD_PARTY_NOTICES.md"), join(extensionOut, "THIRD_PARTY_NOTICES.md"));

    await writeFile(join(stage, "[Content_Types].xml"), `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="txt" ContentType="text/plain" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
</Types>
`);
    await writeFile(join(stage, "extension.vsixmanifest"), `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="cursor-codex-local-helper" Version="${xml(extensionVersion)}" Publisher="cursor-codex-local" />
    <DisplayName>Cursor Codex Local Helper</DisplayName>
    <Description xml:space="preserve">Keeps Cursor custom OpenAI API mode aligned with ready cursor-codex-local providers.</Description>
    <Tags>cursor,codex,openai</Tags>
    <Categories>Other</Categories>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" Version="[1.90.0,)" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
  </Assets>
</PackageManifest>
`);

    const vsix = join(output, "cursor-codex-local-helper.vsix");
    const zip = Bun.spawn(["/usr/bin/zip", "-q", "-r", vsix, "."], { cwd: stage, stdout: "inherit", stderr: "inherit" });
    if (await zip.exited !== 0) throw new Error("VSIX packaging failed");
    await rm(stage, { recursive: true, force: true });
    await cp(join(root, "LICENSE"), join(output, "LICENSE"));
    await cp(join(root, "THIRD_PARTY_NOTICES.md"), join(output, "THIRD_PARTY_NOTICES.md"));
    if (await computeBuildId(root) !== buildId) {
      throw new Error("build inputs changed during the build; retry");
    }
    const finalSourceIdentity = await gitIdentity(root);
    if (finalSourceIdentity.commit !== sourceIdentity.commit || finalSourceIdentity.dirty !== sourceIdentity.dirty) {
      throw new Error("Git source identity changed during the build; retry");
    }
    const cliPath = join(output, "cursor-codex-local");
    const manifest: BuildManifest = {
      schemaVersion: 2,
      buildId,
      builtAt: new Date().toISOString(),
      bunVersion: Bun.version,
      gitCommit: sourceIdentity.commit,
      dirty: sourceIdentity.dirty,
      target: {
        platform: "darwin",
        arch: process.arch,
        minimumOsVersion: await minimumMacOsVersion(cliPath),
      },
      artifacts: {
        cli: { file: "cursor-codex-local", sha256: await sha256(cliPath) },
        vsix: { file: "cursor-codex-local-helper.vsix", sha256: await sha256(vsix) },
      },
    };
    await writeFile(join(output, "build.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    await replaceDirectory(output, dist);
    process.stdout.write(`Built ${buildId.slice(0, 12)}:\n  ${join(dist, "cursor-codex-local")}\n  ${join(dist, "cursor-codex-local-helper.vsix")}\n`);
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function minimumMacOsVersion(path: string): Promise<string> {
  const child = Bun.spawn(["/usr/bin/otool", "-l", path], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`could not inspect CLI minimum macOS version: ${stderr.trim() || `otool exited ${exitCode}`}`);
  const modern = stdout.match(/^\s*minos\s+(\d+\.\d+(?:\.\d+)?)\s*$/m)?.[1];
  const legacy = stdout.match(/cmd LC_VERSION_MIN_MACOSX[\s\S]{0,256}?^\s*version\s+(\d+\.\d+(?:\.\d+)?)\s*$/m)?.[1];
  const version = modern ?? legacy;
  if (!version) throw new Error("could not determine CLI minimum macOS version");
  return version;
}

export async function replaceDirectory(next: string, destination: string): Promise<void> {
  const previous = `${destination}.previous-${process.pid}-${crypto.randomUUID()}`;
  let movedPrevious = false;
  try {
    await rename(destination, previous);
    movedPrevious = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(next, destination);
  } catch (error) {
    if (movedPrevious) {
      try {
        await rename(previous, destination);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], "build directory replacement and restore both failed");
      }
    }
    throw error;
  }
  if (movedPrevious) await rm(previous, { recursive: true, force: true });
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 0) await buildArtifacts();
  else if (args.length === 1 && args[0] === "--source-release-check") {
    await checkSourceRelease(join(import.meta.dir, ".."));
    process.stdout.write("Source release checks passed. Publish source only; do not attach dist artifacts.\n");
  } else {
    throw new Error("usage: bun run scripts/build.ts [--source-release-check]");
  }
}
