import { createHash } from "node:crypto";
import { AppError } from "./errors.ts";

export interface ApiCredential {
  id: string;
  key: string;
  label?: string;
}

export interface ApiCredentialPoolEntry extends ApiCredential {
  index: number;
  cooldownUntil: number;
  dead: boolean;
}

/** In-memory provider-local credential affinity, cooldown, and dead-key state. */
export class ApiCredentialPool {
  private readonly entries: ApiCredentialPoolEntry[];
  private roundRobin = 0;

  constructor(credentials: readonly ApiCredential[]) {
    if (credentials.length === 0) throw new AppError("API credential pool requires at least one credential");
    if (credentials.length > 8) throw new AppError("API credential pool supports at most 8 credentials");
    this.entries = credentials.map((credential, index) => ({
      ...credential,
      index,
      cooldownUntil: 0,
      dead: false,
    }));
  }

  get size(): number {
    return this.entries.length;
  }

  get usableCount(): number {
    return this.entries.filter((entry) => !entry.dead).length;
  }

  acquire(identity: string | null, exclude: ReadonlySet<number>): ApiCredentialPoolEntry | null {
    const now = Date.now();
    if (identity) {
      const hash = createHash("sha256").update(identity).digest();
      const start = hash.readUInt32BE(0) % this.entries.length;
      for (let offset = 0; offset < this.entries.length; offset += 1) {
        const entry = this.entries[(start + offset) % this.entries.length]!;
        if (!entry.dead && entry.cooldownUntil <= now && !exclude.has(entry.index)) return entry;
      }
      return null;
    }
    for (let offset = 0; offset < this.entries.length; offset += 1) {
      const entry = this.entries[(this.roundRobin + offset) % this.entries.length]!;
      if (entry.dead || entry.cooldownUntil > now || exclude.has(entry.index)) continue;
      this.roundRobin = (entry.index + 1) % this.entries.length;
      return entry;
    }
    return null;
  }

  hasAvailable(exclude: ReadonlySet<number>): boolean {
    const now = Date.now();
    return this.entries.some((entry) => !entry.dead && entry.cooldownUntil <= now && !exclude.has(entry.index));
  }

  cooldown(index: number, durationMs: number): void {
    const entry = this.entries[index];
    if (entry) entry.cooldownUntil = Math.max(entry.cooldownUntil, Date.now() + Math.max(0, durationMs));
  }

  markDead(index: number): void {
    const entry = this.entries[index];
    if (entry) entry.dead = true;
  }

  nextAvailableAt(exclude: ReadonlySet<number>): number | null {
    const now = Date.now();
    const pending = this.entries
      .filter((entry) => !entry.dead && !exclude.has(entry.index) && entry.cooldownUntil > now)
      .map((entry) => entry.cooldownUntil);
    return pending.length ? Math.min(...pending) : null;
  }
}
