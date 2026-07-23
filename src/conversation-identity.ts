import { createHash } from "node:crypto";
import { CONVERSATION_MEMORY_TTL_MS } from "./constants.ts";
import type { JsonObject } from "./types.ts";

const MAX_ENTRIES = 256;

interface IdentityEntry {
  key: string;
  model: string;
  weakUser: string | null;
  history: string[];
  anchors: Set<string>;
  lastSeenAt: number;
}

export class ConversationIdentityStore {
  private readonly entries = new Map<string, IdentityEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  resolve(raw: JsonObject, model: string): string {
    const now = this.now();
    this.purge(now);
    const history = requestHistory(raw);
    const fingerprints = history.map(fingerprint);
    const anchors = new Set(history.flatMap(identityAnchors));
    const weakUser = safeString(raw.user);

    let entry = uniqueAnchorMatch(this.entries.values(), anchors)
      ?? bestPrefixMatch(this.entries.values(), fingerprints, model, weakUser);
    if (!entry) {
      entry = {
        key: `ccl-${crypto.randomUUID()}`,
        model,
        weakUser,
        history: fingerprints,
        anchors,
        lastSeenAt: now,
      };
      this.entries.set(entry.key, entry);
    } else {
      entry.model = model;
      entry.weakUser = weakUser ?? entry.weakUser;
      entry.history = fingerprints;
      entry.anchors = anchors;
      entry.lastSeenAt = now;
    }
    return entry.key;
  }

  private purge(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.lastSeenAt > CONVERSATION_MEMORY_TTL_MS) this.entries.delete(key);
    }
    if (this.entries.size <= MAX_ENTRIES) return;
    const oldest = [...this.entries.values()].sort((left, right) => left.lastSeenAt - right.lastSeenAt);
    for (const entry of oldest.slice(0, this.entries.size - MAX_ENTRIES)) this.entries.delete(entry.key);
  }
}

function uniqueAnchorMatch(entries: Iterable<IdentityEntry>, anchors: ReadonlySet<string>): IdentityEntry | null {
  if (anchors.size === 0) return null;
  const matches = [...entries].filter((entry) => [...anchors].some((anchor) => entry.anchors.has(anchor)));
  const keys = new Set(matches.map((entry) => entry.key));
  return keys.size === 1 ? matches[0] ?? null : null;
}

function bestPrefixMatch(
  entries: Iterable<IdentityEntry>,
  history: readonly string[],
  model: string,
  weakUser: string | null,
): IdentityEntry | null {
  // A one-message opening has no distinguishing information. Giving each opening a new identity
  // prevents identical first prompts in separate Cursor tabs from sharing replay state.
  if (history.length <= 1) return null;
  let best: IdentityEntry | null = null;
  let bestScore = -1;
  let tied = false;
  for (const entry of entries) {
    if (entry.weakUser && weakUser && entry.weakUser !== weakUser) continue;
    const common = commonPrefixLength(entry.history, history);
    if (common === 0) continue;
    const score = common * 4 + (entry.model === model ? 2 : 0) + (entry.weakUser && entry.weakUser === weakUser ? 1 : 0);
    if (score > bestScore) {
      best = entry;
      bestScore = score;
      tied = false;
    } else if (score === bestScore && best?.key !== entry.key) {
      tied = true;
    }
  }
  return tied ? null : best;
}

function commonPrefixLength(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length);
  let index = 0;
  while (index < length && left[index] === right[index]) index += 1;
  return index;
}

function requestHistory(raw: JsonObject): JsonObject[] {
  const source = Array.isArray(raw.messages) ? raw.messages : Array.isArray(raw.input) ? raw.input : [];
  return source
    .map(asObject)
    .filter((item): item is JsonObject => !!item)
    .filter((item) => item.role !== "system" && item.role !== "developer" && item.type !== "additional_tools")
    .map((item) => structuredClone(item));
}

function identityAnchors(item: JsonObject): string[] {
  const anchors: string[] = [];
  addAnchor(anchors, "message", item.id);
  if (item.call_id !== undefined || item.tool_call_id !== undefined) anchors.push(`tool-item:${fingerprint(item)}`);
  for (const value of Array.isArray(item.tool_calls) ? item.tool_calls : []) {
    const call = asObject(value);
    if (call) anchors.push(`tool-call:${fingerprint(call)}`);
  }
  for (const value of Array.isArray(item.response_items) ? item.response_items : []) {
    const responseItem = asObject(value);
    addAnchor(anchors, "item", responseItem?.id);
    if (responseItem) anchors.push(`response-item:${fingerprint(responseItem)}`);
  }
  return anchors;
}

function addAnchor(output: string[], kind: string, value: unknown): void {
  if (typeof value === "string" && value.length >= 16 && value.length <= 256) output.push(`${kind}:${value}`);
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function safeString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : null;
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}
