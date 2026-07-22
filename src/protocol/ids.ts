import { createHash } from "node:crypto";

export const CODEX_ID_LIMIT = 64;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function shortenIdentifier(value: string, max = CODEX_ID_LIMIT): string {
  if (value.length <= max) return value;
  const suffix = `_${digest(value)}`;
  return `${value.slice(0, max - suffix.length)}${suffix}`;
}

export function normalizeToolName(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "_") || "tool";
  if (cleaned === value && cleaned.length <= CODEX_ID_LIMIT) return cleaned;
  const suffix = `_${digest(value)}`;
  return `${cleaned.slice(0, CODEX_ID_LIMIT - suffix.length)}${suffix}`;
}

export class IdentifierMap {
  private readonly forward = new Map<string, string>();
  private readonly reverse = new Map<string, string>();

  normalize(value: string): string {
    const known = this.forward.get(value);
    if (known) return known;
    const base = shortenIdentifier(value);
    let candidate = base;
    let collision = 0;
    while (this.reverse.has(candidate) && this.reverse.get(candidate) !== value) {
      collision += 1;
      const suffix = `_${digest(`${value}:${collision}`)}`;
      candidate = `${base.slice(0, CODEX_ID_LIMIT - suffix.length)}${suffix}`;
    }
    this.forward.set(value, candidate);
    this.reverse.set(candidate, value);
    return candidate;
  }

  original(value: string): string {
    return this.reverse.get(value) ?? value;
  }
}
