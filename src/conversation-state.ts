import { createHash } from "node:crypto";
import { CONVERSATION_MEMORY_TTL_MS, TURN_STATE_TTL_MS } from "./constants.ts";
import { sanitizeReasoningItem } from "./protocol/reasoning.ts";
import type { JsonObject } from "./types.ts";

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
  scopeVersion: number;
  turnStartedAt: number;
  turnState: string | null;
  turnStateCapturedAt: number | null;
  turns: ReplayTurn[];
  bytes: number;
}

export interface ConversationScope {
  key: string;
  requestFingerprint: string;
  version: number;
  turnId: string;
}

export interface PreparedConversation {
  body: JsonObject;
  scope: ConversationScope;
  turnState: string | null;
}

export class ConversationStateStore {
  private readonly entries = new Map<string, StateEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  prepare(body: JsonObject, promptCacheKey: string, installationId: string): PreparedConversation {
    return this.prepareInternal(body, promptCacheKey, installationId);
  }

  prepareReplay(body: JsonObject, promptCacheKey: string): PreparedConversation {
    return this.prepareInternal(body, promptCacheKey, null);
  }

  private prepareInternal(body: JsonObject, promptCacheKey: string, installationId: string | null): PreparedConversation {
    const now = this.now();
    this.purge(now);
    const input = objectArray(body.input);
    const prefixFingerprints = inputPrefixFingerprints(input);
    const requestFingerprint = prefixFingerprints[input.length]!;
    let lastUserIndex = -1;
    for (let index = input.length - 1; index >= historyStart(input); index -= 1) {
      const item = input[index]!;
      if (item.role === "user" && (item.type === undefined || item.type === "message")) {
        lastUserIndex = index;
        break;
      }
    }
    const turnId = prefixFingerprints[lastUserIndex >= 0 ? lastUserIndex + 1 : input.length]!;
    const key = `${String(body.model ?? "")}\0${promptCacheKey}`;
    const entry = this.entries.get(key) ?? {
      lastSeenAt: now,
      currentTurnId: turnId,
      scopeVersion: 0,
      turnStartedAt: now,
      turnState: null,
      turnStateCapturedAt: null,
      turns: [],
      bytes: 0,
    };
    if (entry.currentTurnId !== turnId) {
      entry.currentTurnId = turnId;
      entry.turnStartedAt = now;
      entry.turnState = null;
      entry.turnStateCapturedAt = null;
    }
    entry.scopeVersion += 1;
    const scope = { key, requestFingerprint, version: entry.scopeVersion, turnId };
    const turnState = currentTurnState(entry, now);
    entry.lastSeenAt = now;
    this.entries.set(key, entry);

    const replayed = applyReplay(input, entry.turns, prefixFingerprints);
    if (installationId === null) {
      return { body: { ...body, input: replayed }, scope, turnState: null };
    }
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
      turnState,
    };
  }

  captureTurnState(scope: ConversationScope, value: string | null): void {
    if (!value || value.length > 64 * 1024) return;
    const entry = this.entries.get(scope.key);
    const now = this.now();
    if (!ownsScope(entry, scope) || currentTurnState(entry, now)) return;
    entry.turnState = value;
    entry.turnStateCapturedAt = now;
    entry.lastSeenAt = now;
  }

  clearTurnState(scope: ConversationScope): void {
    const entry = this.entries.get(scope.key);
    if (!ownsScope(entry, scope)) return;
    entry.turnState = null;
    entry.turnStateCapturedAt = null;
    entry.lastSeenAt = this.now();
  }

  record(scope: ConversationScope, rawItems: readonly JsonObject[]): void {
    const entry = this.entries.get(scope.key);
    if (!ownsScope(entry, scope)) return;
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
    entry.lastSeenAt = this.now();
    this.purge(entry.lastSeenAt);
  }

  clear(scope: ConversationScope): void {
    const entry = this.entries.get(scope.key);
    if (!ownsScope(entry, scope)) return;
    entry.turns = [];
    entry.bytes = 0;
    entry.turnState = null;
    entry.turnStateCapturedAt = null;
    entry.lastSeenAt = this.now();
  }

  private purge(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.lastSeenAt > CONVERSATION_MEMORY_TTL_MS) this.entries.delete(key);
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

function ownsScope(entry: StateEntry | undefined, scope: ConversationScope): entry is StateEntry {
  return !!entry && entry.currentTurnId === scope.turnId && entry.scopeVersion === scope.version;
}

function currentTurnState(entry: StateEntry, now: number): string | null {
  if (
    !entry.turnState
    || entry.turnStateCapturedAt === null
    || now - entry.turnStateCapturedAt < 0
    || now - entry.turnStateCapturedAt > TURN_STATE_TTL_MS
  ) {
    entry.turnState = null;
    entry.turnStateCapturedAt = null;
  }
  return entry.turnState;
}

function applyReplay(input: JsonObject[], turns: ReplayTurn[], prefixFingerprints: readonly string[]): JsonObject[] {
  const insertions = new Map<number, JsonObject[]>();
  const removals = new Set<number>();
  const currentCallIds = new Set(input.flatMap((item) => isClientToolCall(item) && typeof item.call_id === "string" ? [item.call_id] : []));
  const currentOutputIds = new Set(input.flatMap((item) => isClientToolOutput(item) && typeof item.call_id === "string" ? [item.call_id] : []));
  const existingCallIds = new Set(currentCallIds);
  const existingReasoning = new Set(input.flatMap((item) => item.type === "reasoning" && typeof item.encrypted_content === "string" ? [item.encrypted_content] : []));
  const existingItems = new Set(input.map((item) => JSON.stringify(item)));
  const anchorsByFingerprint = new Map<string, number[]>();
  for (let index = 0; index < input.length; index += 1) {
    const fingerprint = prefixFingerprints[index]!;
    const anchors = anchorsByFingerprint.get(fingerprint);
    if (anchors) anchors.push(index);
    else anchorsByFingerprint.set(fingerprint, [index]);
  }
  const candidates: Array<{ turn: ReplayTurn; anchor: number }> = [];
  for (const turn of turns) {
    // A reasoning/call pair is one atomic replay unit. Replaying a cached call without the
    // matching client output makes every subsequent request invalid after an interrupted tool turn.
    if (turn.callIds.length > 0 && !turn.callIds.every((id) => currentCallIds.has(id) && currentOutputIds.has(id))) continue;
    const anchor = replayAnchor(input, turn, anchorsByFingerprint);
    if (anchor === null) continue;
    candidates.push({ turn, anchor });
  }
  const candidateCounts = new Map<string, number>();
  for (const { turn, anchor } of candidates) {
    const key = `${turn.requestFingerprint}\0${anchor}`;
    candidateCounts.set(key, (candidateCounts.get(key) ?? 0) + 1);
  }
  for (const { turn, anchor } of candidates) {
    if (candidateCounts.get(`${turn.requestFingerprint}\0${anchor}`) !== 1) continue;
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
    if (additions.length > 0) {
      insertions.set(anchor, [...(insertions.get(anchor) ?? []), ...additions.map((item) => structuredClone(item))]);
      if (additions.some((item) => item.type === "reasoning" && typeof item.encrypted_content === "string")) {
        const summaryIndices = summaryOnlyReasoningIndices(input, anchor);
        const suppliedSummary = visibleReasoning(summaryIndices.map((index) => input[index]!));
        const cachedSummary = visibleReasoning(turn.items);
        if (suppliedSummary && suppliedSummary === cachedSummary) {
          for (const index of summaryIndices) removals.add(index);
        }
      }
    }
  }
  if (insertions.size === 0 && removals.size === 0) return input;
  const output: JsonObject[] = [];
  for (let index = 0; index <= input.length; index += 1) {
    output.push(...(insertions.get(index) ?? []));
    if (index < input.length && !removals.has(index)) output.push(input[index]!);
  }
  return output;
}

function replayAnchor(input: JsonObject[], turn: ReplayTurn, anchorsByFingerprint: ReadonlyMap<string, readonly number[]>): number | null {
  for (const index of anchorsByFingerprint.get(turn.requestFingerprint) ?? []) {
    const matchIndex = index + summaryOnlyReasoningIndices(input, index).length;
    const item = input[matchIndex];
    if (!item) continue;
    if (isClientToolCall(item) && typeof item.call_id === "string" && turn.callIds.includes(item.call_id)) return index;
    if (turn.assistantFingerprint && item.type === "message" && item.role === "assistant" && messageFingerprint(item) === turn.assistantFingerprint) return index;
  }
  return null;
}

function summaryOnlyReasoningIndices(input: readonly JsonObject[], start: number): number[] {
  const indices: number[] = [];
  for (let index = start; index < input.length; index += 1) {
    const item = input[index]!;
    if (item.type !== "reasoning" || typeof item.encrypted_content === "string" || !visibleReasoning([item])) break;
    indices.push(index);
  }
  return indices;
}

function visibleReasoning(items: readonly JsonObject[]): string {
  const sections: string[] = [];
  for (const item of items) {
    if (item.type !== "reasoning") continue;
    for (const rawPart of [
      ...(Array.isArray(item.summary) ? item.summary : []),
      ...(Array.isArray(item.content) ? item.content : []),
    ]) {
      const part = asObject(rawPart);
      if (typeof part?.text === "string" && part.text) sections.push(part.text);
    }
  }
  return sections.join("\n\n");
}

function normalizeReplayItems(rawItems: readonly JsonObject[]): JsonObject[] {
  const items: JsonObject[] = [];
  for (const raw of rawItems) {
    if (raw.type === "message") continue;
    let item = structuredClone(raw);
    if (item.type === "reasoning") {
      const sanitized = sanitizeReasoningItem(item, { trustedEncryptedContent: true });
      if (!sanitized || typeof sanitized.encrypted_content !== "string") continue;
      item = sanitized;
    }
    delete item.id;
    items.push(item);
  }
  return items;
}

function isClientToolCall(item: JsonObject): boolean {
  return item.type === "function_call"
    || item.type === "custom_tool_call"
    || (item.type === "tool_search_call" && item.execution === "client");
}

function isClientToolOutput(item: JsonObject): boolean {
  return item.type === "function_call_output"
    || item.type === "custom_tool_call_output"
    || (item.type === "tool_search_output" && item.execution === "client");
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

function historyStart(input: readonly JsonObject[]): number {
  let start = 0;
  while (start < input.length) {
    const item = input[start]!;
    if (item.type === "additional_tools" || (item.type === "message" && item.role === "developer")) start += 1;
    else break;
  }
  return start;
}

export function inputPrefixFingerprints(input: readonly JsonObject[]): string[] {
  const start = historyStart(input);
  const output = new Array<string>(input.length + 1);
  const empty = fingerprint("[]");
  for (let index = 0; index <= start; index += 1) output[index] = empty;

  const hash = createHash("sha256").update("[");
  let count = 0;
  for (let index = start; index < input.length; index += 1) {
    output[index] = hash.copy().update("]").digest("hex");
    if (count > 0) hash.update(",");
    hash.update(JSON.stringify(input[index]));
    count += 1;
  }
  output[input.length] = hash.copy().update("]").digest("hex");
  return output;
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
