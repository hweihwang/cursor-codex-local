import { AppError } from "./errors.ts";
import type { JsonObject, RateLimitSnapshot, RateLimitWindow } from "./types.ts";

export const RATE_LIMIT_SNAPSHOT_MAX_AGE_MS = 15 * 60 * 1_000;

export function parseRateLimitEvent(event: JsonObject, observedAt = Date.now()): RateLimitSnapshot | null {
  if (event.type !== "codex.rate_limits") return null;
  const rateLimits = asObject(event.rate_limits);
  const primary = parseWindow(asObject(rateLimits?.primary));
  if (!primary) return null;
  return {
    limitName: safeName(event.metered_limit_name) ?? safeName(event.limit_name),
    primary,
    observedAt: safeObservedAt(observedAt),
  };
}

export function parseRateLimitHeaders(
  headers: Headers | JsonObject,
  observedAt = Date.now(),
): RateLimitSnapshot | null {
  const usedPercent = percentage(headerValue(headers, "x-codex-primary-used-percent"));
  if (usedPercent === null) return null;
  return {
    limitName: safeName(headerValue(headers, "x-codex-limit-name")),
    primary: {
      usedPercent,
      windowMinutes: positiveInteger(headerValue(headers, "x-codex-primary-window-minutes")),
      resetsAt: positiveInteger(headerValue(headers, "x-codex-primary-reset-at")),
    },
    observedAt: safeObservedAt(observedAt),
  };
}

export function currentRateLimitSnapshot(
  snapshot: RateLimitSnapshot | null | undefined,
  now = Date.now(),
): RateLimitSnapshot | null {
  if (!snapshot || !Number.isFinite(snapshot.observedAt)) return null;
  const age = now - snapshot.observedAt;
  return age >= -RATE_LIMIT_SNAPSHOT_MAX_AGE_MS && age <= RATE_LIMIT_SNAPSHOT_MAX_AGE_MS ? snapshot : null;
}

export function withRateLimitContext(
  error: unknown,
  snapshot: RateLimitSnapshot | null | undefined,
  now = Date.now(),
): unknown {
  if (!(error instanceof AppError) || error.status !== 429 || error.message.includes("primary limit ")) return error;
  const current = currentRateLimitSnapshot(snapshot, now);
  if (!current) return error;
  const label = current.limitName ? `${current.limitName} primary limit` : "primary limit";
  let context = `${label} ${formatPercent(current.primary.usedPercent)}% used`;
  if (current.primary.resetsAt !== null && current.primary.resetsAt * 1_000 > now) {
    context += `, resets ${formatResetTime(current.primary.resetsAt)}`;
  }
  return new AppError(
    `${error.message} (${context})`,
    error.status,
    error.type,
    error.code,
    error.retryAfterMs,
    error.retryable,
  );
}

function parseWindow(value: JsonObject | null): RateLimitWindow | null {
  const usedPercent = percentage(value?.used_percent);
  if (usedPercent === null) return null;
  return {
    usedPercent,
    windowMinutes: positiveInteger(value?.window_minutes),
    resetsAt: positiveInteger(value?.reset_at),
  };
}

function headerValue(headers: Headers | JsonObject, expected: string): unknown {
  if (headers instanceof Headers) return headers.get(expected);
  for (const [name, raw] of Object.entries(headers)) {
    if (name.toLowerCase() !== expected) continue;
    return Array.isArray(raw) ? raw[0] : raw;
  }
  return null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const parsed = typeof value === "number" ? value : Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function percentage(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function positiveInteger(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function safeName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : null;
}

function safeObservedAt(value: number): number {
  return Number.isFinite(value) ? value : Date.now();
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function formatResetTime(epochSeconds: number): string {
  return new Date(epochSeconds * 1_000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}
