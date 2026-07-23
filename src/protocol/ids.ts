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

  constructor(private readonly normalizeBase: (value: string) => string = shortenIdentifier) {}

  normalize(value: string): string {
    const known = this.forward.get(value);
    if (known) return known;
    const base = this.normalizeBase(value);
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

  normalizeWire(value: string): string {
    return this.reverse.has(value) ? value : this.normalize(value);
  }

  alias(value: string, normalized: string): boolean {
    const known = this.forward.get(value);
    if (known) return known === normalized;
    const original = this.reverse.get(normalized);
    if (original && original !== value) return false;
    this.forward.set(value, normalized);
    this.reverse.set(normalized, value);
    return true;
  }

  original(value: string): string {
    return this.reverse.get(value) ?? value;
  }

  reverseMappings(): Map<string, string> {
    return new Map(this.reverse);
  }
}

export function qualifyToolName(namespace: string, name: string): string {
  const prefix = namespace.endsWith("__") ? namespace : `${namespace}__`;
  return name.startsWith(prefix) ? name : `${prefix}${name}`;
}
