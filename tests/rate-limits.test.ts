import { describe, expect, test } from "bun:test";
import { AppError } from "../src/errors.ts";
import {
  currentRateLimitSnapshot,
  parseRateLimitEvent,
  parseRateLimitHeaders,
  withRateLimitContext,
} from "../src/rate-limits.ts";

describe("Codex rate limits", () => {
  test("parses the native websocket event using Codex epoch-second semantics", () => {
    expect(parseRateLimitEvent({
      type: "codex.rate_limits",
      metered_limit_name: "gpt-5.6",
      rate_limits: {
        primary: { used_percent: 94.25, window_minutes: 300, reset_at: 1_800_000_000 },
        secondary: { used_percent: 50, window_minutes: 10_080, reset_at: 1_900_000_000 },
      },
    }, 123)).toEqual({
      limitName: "gpt-5.6",
      primary: { usedPercent: 94.25, windowMinutes: 300, resetsAt: 1_800_000_000 },
      observedAt: 123,
    });
  });

  test("parses only the allowlisted HTTP or metadata headers", () => {
    const headers = new Headers({
      "x-codex-primary-used-percent": "12.5",
      "x-codex-primary-window-minutes": "60",
      "x-codex-primary-reset-at": "1800000000",
      "x-codex-limit-name": "codex",
      authorization: "secret",
    });
    expect(parseRateLimitHeaders(headers, 456)).toEqual({
      limitName: "codex",
      primary: { usedPercent: 12.5, windowMinutes: 60, resetsAt: 1_800_000_000 },
      observedAt: 456,
    });
    expect(parseRateLimitHeaders({
      "X-Codex-Primary-Used-Percent": ["8"],
      "X-Codex-Primary-Reset-At": ["1800000001"],
    }, 789)).toEqual({
      limitName: null,
      primary: { usedPercent: 8, windowMinutes: null, resetsAt: 1_800_000_001 },
      observedAt: 789,
    });
    expect(parseRateLimitHeaders({ authorization: "secret" })).toBeNull();
  });

  test("adds fresh quota context only to 429 errors", () => {
    const now = 1_700_000_000_000;
    const snapshot = {
      limitName: null,
      primary: { usedPercent: 94, windowMinutes: 300, resetsAt: Math.floor(now / 1_000) + 3_600 },
      observedAt: now,
    };
    const contextual = withRateLimitContext(
      new AppError("usage limit reached", 429, "rate_limit_error", "rate_limit_exceeded", 1_000, true),
      snapshot,
      now,
    ) as AppError;
    expect(contextual.message).toContain("usage limit reached (primary limit 94% used, resets ");
    expect(contextual.retryAfterMs).toBe(1_000);
    expect(withRateLimitContext(new AppError("bad", 400), snapshot, now)).toHaveProperty("message", "bad");
    expect(currentRateLimitSnapshot({ ...snapshot, observedAt: now - 16 * 60 * 1_000 }, now)).toBeNull();
  });

  test("rejects malformed event and header values", () => {
    expect(parseRateLimitEvent({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: "NaN" } } })).toBeNull();
    expect(parseRateLimitEvent({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: -0.1 } } })).toBeNull();
    expect(parseRateLimitEvent({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 100.1 } } })).toBeNull();
    expect(parseRateLimitHeaders({ "x-codex-primary-used-percent": "Infinity" })).toBeNull();
    expect(parseRateLimitHeaders({ "x-codex-primary-used-percent": "-1" })).toBeNull();
    expect(parseRateLimitHeaders({ "x-codex-primary-used-percent": "101" })).toBeNull();
    expect(parseRateLimitHeaders({ "x-codex-primary-used-percent": "0" })?.primary.usedPercent).toBe(0);
    expect(parseRateLimitHeaders({ "x-codex-primary-used-percent": "100" })?.primary.usedPercent).toBe(100);
    expect(parseRateLimitHeaders({ "x-codex-primary-used-percent": " " })).toBeNull();
  });
});
