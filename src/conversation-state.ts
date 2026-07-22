import { createHash } from "node:crypto";
import { sanitizeReasoningItem } from "./protocol/reasoning.ts";
import type { JsonObject } from "./types.ts";

const ENTRY_TTL_MS = 60 * 60 * 1_000;
const MAX_ENTRIES = 128;
const MAX_TURNS_PER_ENTRY = 128;
const MAX_BYTES_PER_ENTRY = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

interface ReplayTurn {
  requestFingerprint: string;
  callIds: string[];
  assistantFingerprint: string | null;
  items: JsonObject[];
  fingerprint: string;
  bytes: number;
}

interface StateEntry {
  lastSeenAt: number;
  currentTurnId: string;
  turnStartedAt: number;
  turnState: string | null;
  turns: ReplayTurn[];
  bytes: number;
}

export interface ConversationScope {
  key: string;
  requestFingerprint: string;
  turnId: string;
}

export interface PreparedConversation {
  body: JsonObject;
  scope: ConversationScope;
  turnState: string | null;
}

export class ConversationStateStore {
  private readonly entries = new Map<string, StateEntry>();

  prepare(body: JsonObject, promptCacheKey: string, installationId: string): PreparedConversation {
    const now = Date.now();
    this.purge(now);
    const input = objectArray(body.input);
    const history = historyItems(input);
    const requestFingerprint = inputFingerprint(history);
    let lastUserIndex = -1;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const item = history[index]!;
      if (item.role === "user" && (item.type === undefined || item.type === "message")) {
        lastUserIndex = index;
        break;
      }
    }
    const turnId = inputFingerprint(history.slice(0, lastUserIndex >= 0 ? lastUserIndex + 1 : history.length));
    const key = `${String(body.model ?? "")}\0${promptCacheKey}`;
    const scope = { key, requestFingerprint, turnId };
    const entry = this.entries.get(key) ?? {
      lastSeenAt: now,
      currentTurnId: turnId,
      turnStartedAt: now,
      turnState: null,
      turns: [],
      bytes: 0,
    };
    if (entry.currentTurnId !== turnId) {
      entry.currentTurnId = turnId;
      entry.turnStartedAt = now;
      entry.turnState = null;
    }
    entry.lastSeenAt = now;
    this.entries.set(key, entry);

    const replayed = applyReplay(input, entry.turns);
    const suppliedMetadata = asObject(body.client_metadata) ? { ...asObject(body.client_metadata)! } : {};
    const suppliedWindowId = suppliedMetadata["x-codex-window-id"] ?? suppliedMetadata.window_id;
    const windowId = typeof suppliedWindowId === "string" && /^[\x20-\x7e]{1,256}$/.test(suppliedWindowId)
      ? suppliedWindowId : `${deterministicUuid(`window\0${installationId}`)}:0`;
    for (const key of RESERVED_METADATA_KEYS) delete suppliedMetadata[key];
    const conversationId = deterministicUuid(`conversation\0${installationId}\0${promptCacheKey}`);
    const metadataTurnId = deterministicUuid(`turn\0${installationId}\0${promptCacheKey}\0${turnId}`);
    const clientMetadata: JsonObject = {};
    clientMetadata.installation_id = installationId;
    clientMetadata["x-codex-installation-id"] = installationId;
    clientMetadata.session_id = conversationId;
    clientMetadata.thread_id = conversationId;
    clientMetadata.turn_id = metadataTurnId;
    clientMetadata["x-codex-window-id"] = windowId;
    clientMetadata["x-codex-turn-metadata"] = asciiJsonStringify({
      installation_id: installationId,
      session_id: conversationId,
      thread_id: conversationId,
      turn_id: metadataTurnId,
      window_id: windowId,
      request_kind: "turn",
      turn_started_at_unix_ms: entry.turnStartedAt,
      ...suppliedMetadata,
    });
    return {
      body: { ...body, input: replayed, client_metadata: clientMetadata },
      scope,
      turnState: entry.turnState,
    };
  }

  captureTurnState(scope: ConversationScope, value: string | null): void {
    if (!value || value.length > 64 * 1024) return;
    const entry = this.entries.get(scope.key);
    if (!entry || entry.currentTurnId !== scope.turnId || entry.turnState) return;
    entry.turnState = value;
    entry.lastSeenAt = Date.now();
  }

  record(scope: ConversationScope, rawItems: readonly JsonObject[]): void {
    const entry = this.entries.get(scope.key);
    if (!entry) return;
    const items = normalizeReplayItems(rawItems);
    if (items.length === 0) return;
    const callIds = items.flatMap((item) => isClientToolCall(item) && typeof item.call_id === "string" ? [item.call_id] : []);
    const assistant = rawItems.find((item) => item.type === "message" && item.role === "assistant");
    const assistantFingerprint = assistant ? messageFingerprint(assistant) : null;
    if (callIds.length === 0 && !assistantFingerprint) return;
    const turnFingerprint = fingerprint({ request: scope.requestFingerprint, items });
    if (entry.turns.some((turn) => turn.fingerprint === turnFingerprint)) return;
    const bytes = Buffer.byteLength(JSON.stringify(items));
    if (bytes > MAX_BYTES_PER_ENTRY) return;
    entry.turns.push({
      requestFingerprint: scope.requestFingerprint,
      callIds,
      assistantFingerprint,
      items,
      fingerprint: turnFingerprint,
      bytes,
    });
    entry.bytes += bytes;
    while (entry.turns.length > MAX_TURNS_PER_ENTRY || entry.bytes > MAX_BYTES_PER_ENTRY) {
      entry.bytes -= entry.turns.shift()?.bytes ?? 0;
    }
    entry.lastSeenAt = Date.now();
    this.purge(entry.lastSeenAt);
  }

  clear(scope: ConversationScope): void {
    const entry = this.entries.get(scope.key);
    if (!entry) return;
    entry.turns = [];
    entry.bytes = 0;
    entry.turnState = null;
    entry.lastSeenAt = Date.now();
  }

  private purge(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.lastSeenAt > ENTRY_TTL_MS) this.entries.delete(key);
    }
    let totalBytes = [...this.entries.values()].reduce((total, entry) => total + entry.bytes, 0);
    if (this.entries.size <= MAX_ENTRIES && totalBytes <= MAX_TOTAL_BYTES) return;
    const oldest = [...this.entries.entries()].sort((left, right) => left[1].lastSeenAt - right[1].lastSeenAt);
    for (const [key, entry] of oldest) {
      if (this.entries.size <= MAX_ENTRIES && totalBytes <= MAX_TOTAL_BYTES) break;
      this.entries.delete(key);
      totalBytes -= entry.bytes;
    }
  }
}

function applyReplay(input: JsonObject[], turns: ReplayTurn[]): JsonObject[] {
  const insertions = new Map<number, JsonObject[]>();
  const existingCallIds = new Set(input.flatMap((item) => isClientToolCall(item) && typeof item.call_id === "string" ? [item.call_id] : []));
  const existingReasoning = new Set(input.flatMap((item) => item.type === "reasoning" && typeof item.encrypted_content === "string" ? [item.encrypted_content] : []));
  const existingItems = new Set(input.map((item) => JSON.stringify(item)));
  for (const turn of turns) {
    const anchor = replayAnchor(input, turn);
    if (anchor === null) continue;
    const additions = turn.items.filter((item) => {
      if (isClientToolCall(item) && typeof item.call_id === "string") {
        if (existingCallIds.has(item.call_id)) return false;
        existingCallIds.add(item.call_id);
        return true;
      }
      if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
        if (existingReasoning.has(item.encrypted_content)) return false;
        existingReasoning.add(item.encrypted_content);
        return true;
      }
      const serialized = JSON.stringify(item);
      if (existingItems.has(serialized)) return false;
      existingItems.add(serialized);
      return true;
    });
    if (additions.length > 0) insertions.set(anchor, [...(insertions.get(anchor) ?? []), ...additions.map((item) => structuredClone(item))]);
  }
  if (insertions.size === 0) return input;
  const output: JsonObject[] = [];
  for (let index = 0; index <= input.length; index += 1) {
    output.push(...(insertions.get(index) ?? []));
    if (index < input.length) output.push(input[index]!);
  }
  return output;
}

function replayAnchor(input: JsonObject[], turn: ReplayTurn): number | null {
  for (let index = 0; index < input.length; index += 1) {
    if (inputFingerprint(historyItems(input.slice(0, index))) !== turn.requestFingerprint) continue;
    const item = input[index]!;
    if (isClientToolCall(item) && typeof item.call_id === "string" && turn.callIds.includes(item.call_id)) return index;
    if (turn.assistantFingerprint && item.type === "message" && item.role === "assistant" && messageFingerprint(item) === turn.assistantFingerprint) return index;
  }
  return null;
}

function normalizeReplayItems(rawItems: readonly JsonObject[]): JsonObject[] {
  const items: JsonObject[] = [];
  for (const raw of rawItems) {
    if (raw.type === "message") continue;
    let item = structuredClone(raw);
    if (item.type === "reasoning") {
      const sanitized = sanitizeReasoningItem(item);
      if (!sanitized || typeof sanitized.encrypted_content !== "string") continue;
      item = sanitized;
    }
    delete item.id;
    items.push(item);
  }
  return items;
}

function isClientToolCall(item: JsonObject): boolean {
  return item.type === "function_call" || item.type === "custom_tool_call" || item.type === "tool_search_call";
}

function messageFingerprint(item: JsonObject): string | null {
  if (item.type !== "message" || item.role !== "assistant") return null;
  const content = Array.isArray(item.content) ? item.content : [];
  const text = content.map((value) => {
    const part = asObject(value);
    return typeof part?.text === "string" ? part.text : typeof part?.refusal === "string" ? part.refusal : "";
  }).join("");
  return text ? fingerprint(text) : null;
}

function inputFingerprint(input: readonly JsonObject[]): string {
  return fingerprint(JSON.stringify(input));
}

function historyItems(input: readonly JsonObject[]): JsonObject[] {
  let start = 0;
  while (start < input.length) {
    const item = input[start]!;
    if (item.type === "additional_tools" || (item.type === "message" && item.role === "developer")) start += 1;
    else break;
  }
  return input.slice(start);
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

function deterministicUuid(value: string): string {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function asciiJsonStringify(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function objectArray(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value.map(asObject).filter((item): item is JsonObject => !!item).map((item) => structuredClone(item))
    : [];
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

const RESERVED_METADATA_KEYS = [
  "installation_id",
  "x-codex-installation-id",
  "session_id",
  "thread_id",
  "turn_id",
  "window_id",
  "x-codex-window-id",
  "x-codex-turn-metadata",
  "x-codex-turn-state",
  "request_kind",
  "turn_started_at_unix_ms",
  "compaction",
  "forked_from_thread_id",
  "parent_thread_id",
  "x-codex-parent-thread-id",
  "subagent_kind",
  "x-openai-subagent",
  "thread_source",
  "sandbox",
  "workspaces",
] as const;
