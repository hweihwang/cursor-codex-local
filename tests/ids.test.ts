import { describe, expect, test } from "bun:test";
import { CODEX_ID_LIMIT, IdentifierMap, normalizeToolName, shortenIdentifier } from "../src/protocol/ids.ts";

describe("Codex identifiers", () => {
  test("preserves valid boundary values", () => {
    const value = "a".repeat(CODEX_ID_LIMIT);
    expect(shortenIdentifier(value)).toBe(value);
  });

  test("shortens deterministically and collision-safely", () => {
    const first = "call_" + "a".repeat(90);
    const second = first + "b";
    const ids = new IdentifierMap();
    expect(ids.normalize(first)).toHaveLength(64);
    expect(ids.normalize(first)).toBe(ids.normalize(first));
    expect(ids.normalize(first)).not.toBe(ids.normalize(second));
    expect(ids.original(ids.normalize(first))).toBe(first);
  });

  test("sanitizes and hashes tool names", () => {
    const original = "mcp.tool/" + "x".repeat(80);
    const normalized = normalizeToolName(original);
    expect(normalized).toHaveLength(64);
    expect(normalized).toMatch(/^[a-zA-Z0-9_-]+$/);
  });
});
