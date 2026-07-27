declare const __CCL_BUILD_ID__: string | undefined;

export const BUILD_ID = typeof __CCL_BUILD_ID__ === "string" && __CCL_BUILD_ID__.length > 0
  ? __CCL_BUILD_ID__
  : "development";

export interface LegacyBuildManifest {
  schemaVersion: 1;
  buildId: string;
  builtAt: string;
  bunVersion: string;
}

export interface BuildArtifactDigest {
  file: string;
  sha256: string;
}

export interface BuildManifest {
  schemaVersion: 2;
  buildId: string;
  builtAt: string;
  bunVersion: string;
  gitCommit: string;
  dirty: boolean;
  target: {
    platform: "darwin";
    arch: "arm64" | "x64";
    minimumOsVersion: string;
  };
  artifacts: {
    cli: BuildArtifactDigest;
    vsix: BuildArtifactDigest;
  };
}

export type ParsedBuildManifest = LegacyBuildManifest | BuildManifest;

export function parseBuildManifest(value: unknown): ParsedBuildManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const manifest = value as Record<string, unknown>;
  if (!validBaseManifest(manifest)) return null;
  if (manifest.schemaVersion === 1) return manifest as unknown as LegacyBuildManifest;
  if (manifest.schemaVersion !== 2) return null;
  const target = manifest.target;
  const artifacts = manifest.artifacts;
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  if (!artifacts || typeof artifacts !== "object" || Array.isArray(artifacts)) return null;
  const targetRecord = target as Record<string, unknown>;
  const artifactRecord = artifacts as Record<string, unknown>;
  return typeof manifest.gitCommit === "string"
    && /^[0-9a-f]{40}$/.test(manifest.gitCommit)
    && typeof manifest.dirty === "boolean"
    && targetRecord.platform === "darwin"
    && (targetRecord.arch === "arm64" || targetRecord.arch === "x64")
    && typeof targetRecord.minimumOsVersion === "string"
    && /^\d+\.\d+(?:\.\d+)?$/.test(targetRecord.minimumOsVersion)
    && validArtifact(artifactRecord.cli)
    && validArtifact(artifactRecord.vsix)
    ? manifest as unknown as BuildManifest
    : null;
}

function validBaseManifest(manifest: Record<string, unknown>): boolean {
  return (manifest.schemaVersion === 1 || manifest.schemaVersion === 2)
    && typeof manifest.buildId === "string"
    && /^[0-9a-f]{64}$/.test(manifest.buildId)
    && typeof manifest.builtAt === "string"
    && Number.isFinite(Date.parse(manifest.builtAt))
    && typeof manifest.bunVersion === "string";
}

function validArtifact(value: unknown): value is BuildArtifactDigest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const artifact = value as Record<string, unknown>;
  return typeof artifact.file === "string"
    && artifact.file.length > 0
    && !artifact.file.includes("/")
    && typeof artifact.sha256 === "string"
    && /^[0-9a-f]{64}$/.test(artifact.sha256);
}
