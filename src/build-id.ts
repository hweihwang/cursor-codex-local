declare const __CCL_BUILD_ID__: string | undefined;

export const BUILD_ID = typeof __CCL_BUILD_ID__ === "string" && __CCL_BUILD_ID__.length > 0
  ? __CCL_BUILD_ID__
  : "development";

export interface BuildManifest {
  schemaVersion: 1;
  buildId: string;
  builtAt: string;
  bunVersion: string;
}

export function parseBuildManifest(value: unknown): BuildManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const manifest = value as Partial<BuildManifest>;
  return manifest.schemaVersion === 1
    && typeof manifest.buildId === "string"
    && /^[0-9a-f]{64}$/.test(manifest.buildId)
    && typeof manifest.builtAt === "string"
    && Number.isFinite(Date.parse(manifest.builtAt))
    && typeof manifest.bunVersion === "string"
    ? manifest as BuildManifest
    : null;
}
