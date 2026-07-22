import { AppError } from "../errors.ts";
import type { JsonObject, Usage } from "../types.ts";
import { IdentifierMap } from "./ids.ts";

interface ToolState {
  slot: number;
  aliases: Set<string>;
  callId: string;
  name: string;
  type: "function_call" | "custom_tool_call" | "tool_search_call";
  payload: string;
  emittedLength: number;
  announced: boolean;
}

export interface ChatAccumulatorOptions {
  publicModel: string;
  reverseToolNames?: Map<string, string>;
  wantsUsage?: boolean;
  id?: string;
  created?: number;
}

export class ChatAccumulator {
  private id: string;
  private created: number;
  private model: string;
  private sentRole = false;
  private terminal = false;
  private finishReason: string | null = null;
  private usage: Usage | null = null;
  private readonly aliases = new Map<string, ToolState>();
  private readonly calls: ToolState[] = [];
  private readonly textDeltaItems = new Set<string>();
  private readonly textParts: string[] = [];
  private readonly reasoningDeltaItems = new Set<string>();
  private readonly reasoningParts: string[] = [];
  private readonly outputItemKeys = new Set<string>();
  private readonly outputItems: JsonObject[] = [];
  private readonly ids = new IdentifierMap();

  constructor(private readonly options: ChatAccumulatorOptions) {
    this.id = options.id ?? `chatcmpl-${crypto.randomUUID()}`;
    this.created = options.created ?? Math.floor(Date.now() / 1000);
    this.model = options.publicModel;
  }

  consume(event: JsonObject): JsonObject[] {
    this.updateMetadata(event);
    const type = event.type;
    if (typeof type !== "string") return [];
    switch (type) {
      case "response.created":
        return this.roleChunks();
      case "response.output_text.delta":
      case "response.refusal.delta":
        return this.textDelta(event);
      case "response.output_text.done":
      case "response.refusal.done":
        return this.textDone(event);
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        return this.reasoningDelta(event);
      case "response.reasoning_summary_text.done":
      case "response.reasoning_text.done":
        return this.reasoningDone(event);
      case "response.output_item.added":
        return this.toolAdded(event);
      case "response.function_call_arguments.delta":
      case "response.custom_tool_call_input.delta":
        return this.toolDelta(event);
      case "response.function_call_arguments.done":
      case "response.custom_tool_call_input.done":
        return this.toolPayloadDone(event);
      case "response.output_item.done":
        return this.itemDone(event);
      case "response.completed":
        return this.complete(event, "stop");
      case "response.incomplete":
        return this.complete(event, "length");
      case "response.failed":
      case "response.cancelled":
      case "error":
        throw new AppError(extractError(event), 502, "upstream_error");
      default:
        return [];
    }
  }

  assertTerminal(): void {
    if (!this.terminal) throw new AppError("upstream stream ended before a terminal response event", 502, "upstream_protocol_error");
  }

  toCompletion(): JsonObject {
    this.assertTerminal();
    const toolCalls = this.calls
      .filter((call) => call.name && call.callId)
      .sort((left, right) => left.slot - right.slot)
      .map((call) => ({
        id: call.callId,
        type: "function",
        function: { name: this.restoreName(call.name), arguments: call.payload },
      }));
    const message: JsonObject = {
      role: "assistant",
      content: this.textParts.length ? this.textParts.join("") : null,
    };
    if (toolCalls.length) message.tool_calls = toolCalls;
    if (this.reasoningParts.length) message.reasoning_content = this.reasoningParts.join("");
    const responseItems = this.responseItems();
    if (responseItems.length) message.response_items = responseItems;
    const result: JsonObject = {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, message, logprobs: null, finish_reason: this.finishReason ?? "stop" }],
    };
    if (this.usage) result.usage = this.usage;
    return result;
  }

  responseItems(): JsonObject[] {
    const items = this.outputItems.map((item) => structuredClone(item));
    const callIds = new Set(items.flatMap((item) => typeof item.call_id === "string" ? [item.call_id] : []));
    for (const call of this.calls) {
      if (!call.callId || !call.name || callIds.has(call.callId)) continue;
      items.push(call.type === "custom_tool_call"
        ? { type: "custom_tool_call", call_id: call.callId, name: call.name, input: call.payload }
        : call.type === "tool_search_call"
          ? { type: "tool_search_call", call_id: call.callId, execution: "client", arguments: parseJsonOrString(call.payload) }
          : { type: "function_call", call_id: call.callId, name: call.name, arguments: call.payload });
    }
    if (!items.some((item) => item.type === "message") && this.textParts.length) {
      items.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: this.textParts.join("") }],
      });
    }
    return items;
  }

  private updateMetadata(event: JsonObject): void {
    const response = asObject(event.response);
    const id = stringValue(response?.id) ?? stringValue(event.response_id);
    if (id) this.id = id;
    const created = response?.created_at;
    if (typeof created === "number" && Number.isFinite(created)) this.created = Math.floor(created);
  }

  private roleChunks(): JsonObject[] {
    if (this.sentRole) return [];
    this.sentRole = true;
    return [this.chunk({ role: "assistant", content: "" }, null)];
  }

  private textDelta(event: JsonObject): JsonObject[] {
    const delta = stringValue(event.delta);
    if (!delta) return [];
    this.textDeltaItems.add(textItemKey(event));
    this.textParts.push(delta);
    return [...this.roleChunks(), this.chunk({ content: delta }, null)];
  }

  private textDone(event: JsonObject): JsonObject[] {
    const key = textItemKey(event);
    if (this.textDeltaItems.has(key)) return [];
    const text = stringValue(event.text) ?? stringValue(event.refusal);
    if (!text) return [];
    this.textDeltaItems.add(key);
    this.textParts.push(text);
    return [...this.roleChunks(), this.chunk({ content: text }, null)];
  }

  private reasoningDelta(event: JsonObject): JsonObject[] {
    const delta = stringValue(event.delta);
    if (!delta) return [];
    this.reasoningDeltaItems.add(reasoningItemKey(event));
    this.reasoningParts.push(delta);
    return [...this.roleChunks(), this.chunk({ reasoning_content: delta }, null)];
  }

  private reasoningDone(event: JsonObject): JsonObject[] {
    const key = reasoningItemKey(event);
    if (this.reasoningDeltaItems.has(key)) return [];
    const text = stringValue(event.text);
    if (!text) return [];
    this.reasoningDeltaItems.add(key);
    this.reasoningParts.push(text);
    return [...this.roleChunks(), this.chunk({ reasoning_content: text }, null)];
  }

  private toolAdded(event: JsonObject): JsonObject[] {
    const item = asObject(event.item);
    if (!isClientTool(item)) return [];
    const state = this.ensureTool(event, item);
    return this.maybeAnnounce(state);
  }

  private toolDelta(event: JsonObject): JsonObject[] {
    const delta = stringValue(event.delta);
    if (!delta) return [];
    const state = this.ensureTool(event);
    state.payload += delta;
    if (!state.announced) return [];
    state.emittedLength += delta.length;
    return [this.chunk({ tool_calls: [{ index: state.slot, function: { arguments: delta } }] }, null)];
  }

  private toolPayloadDone(event: JsonObject): JsonObject[] {
    const state = this.ensureTool(event);
    const full = stringValue(event.arguments) ?? stringValue(event.input) ?? "";
    if (full && state.payload.length === 0) state.payload = full;
    const chunks = this.maybeAnnounce(state);
    return [...chunks, ...this.emitMissingPayload(state, full || state.payload)];
  }

  private itemDone(event: JsonObject): JsonObject[] {
    const item = asObject(event.item);
    if (!item) return [];
    this.rememberOutputItem(item, event);
    if (isClientTool(item)) {
      const state = this.ensureTool(event, item);
      if (!state.callId) state.callId = this.ids.normalize(stringValue(item.id) ?? `call_${state.slot}`);
      const full = toolPayload(item);
      if (full && state.payload.length === 0) state.payload = full;
      const chunks = this.maybeAnnounce(state);
      return [...chunks, ...this.emitMissingPayload(state, full ?? state.payload)];
    }
    if (item.type === "reasoning") return this.reasoningItemFallback(item, event);
    if (item.type === "message") return this.messageFallback(item, event);
    return [];
  }

  private complete(event: JsonObject, defaultFinish: string): JsonObject[] {
    if (this.terminal) return [];
    const response = asObject(event.response);
    const chunks: JsonObject[] = [];
    const output = Array.isArray(response?.output) ? response.output : [];
    for (let index = 0; index < output.length; index += 1) {
      const item = asObject(output[index]);
      if (!item) continue;
      const synthetic: JsonObject = { item, output_index: index };
      chunks.push(...this.itemDone(synthetic));
    }
    this.usage = usageFromResponse(response);
    this.finishReason = this.calls.some((call) => call.name && call.callId) ? "tool_calls" : finishReason(response, defaultFinish);
    this.terminal = true;
    const terminalDelta: JsonObject = {};
    const responseItems = this.responseItems();
    if (responseItems.length) terminalDelta.response_items = responseItems;
    chunks.push(...this.roleChunks(), this.chunk(terminalDelta, this.finishReason));
    if (this.options.wantsUsage && this.usage) chunks.push(this.usageChunk());
    return chunks;
  }

  private messageFallback(item: JsonObject, event: JsonObject): JsonObject[] {
    const content = Array.isArray(item.content) ? item.content : [];
    const chunks: JsonObject[] = [];
    for (let index = 0; index < content.length; index += 1) {
      const part = asObject(content[index]);
      const text = stringValue(part?.text) ?? stringValue(part?.refusal);
      const key = textItemKey({ ...event, item_id: item.id, content_index: index }, item);
      if (!text || this.textDeltaItems.has(key)) continue;
      this.textDeltaItems.add(key);
      this.textParts.push(text);
      chunks.push(...this.roleChunks(), this.chunk({ content: text }, null));
    }
    return chunks;
  }

  private reasoningItemFallback(item: JsonObject, event: JsonObject): JsonObject[] {
    const chunks: JsonObject[] = [];
    const keyedEvent = typeof item.id === "string" ? { ...event, item_id: item.id } : event;
    const summary = Array.isArray(item.summary) ? item.summary : [];
    for (let index = 0; index < summary.length; index += 1) {
      const part = asObject(summary[index]);
      const text = stringValue(part?.text);
      const key = reasoningItemKey({ ...keyedEvent, summary_index: index });
      if (!text || this.reasoningDeltaItems.has(key)) continue;
      this.reasoningDeltaItems.add(key);
      this.reasoningParts.push(text);
      chunks.push(...this.roleChunks(), this.chunk({ reasoning_content: text }, null));
    }
    const content = Array.isArray(item.content) ? item.content : [];
    for (let index = 0; index < content.length; index += 1) {
      const part = asObject(content[index]);
      const text = stringValue(part?.text);
      const key = reasoningItemKey({ ...keyedEvent, content_index: index, type: "response.reasoning_text.done" });
      if (!text || this.reasoningDeltaItems.has(key)) continue;
      this.reasoningDeltaItems.add(key);
      this.reasoningParts.push(text);
      chunks.push(...this.roleChunks(), this.chunk({ reasoning_content: text }, null));
    }
    return chunks;
  }

  private rememberOutputItem(item: JsonObject, event: JsonObject): void {
    const key = outputItemKey(item, event);
    if (this.outputItemKeys.has(key)) return;
    this.outputItemKeys.add(key);
    const clone = structuredClone(item);
    if (clone.type === "tool_search_call" && clone.execution === "client" && typeof clone.call_id !== "string" && typeof clone.id === "string") clone.call_id = clone.id;
    if (isClientTool(clone) && typeof clone.call_id === "string") clone.call_id = this.ids.normalize(clone.call_id);
    this.outputItems.push(clone);
  }

  private ensureTool(event: JsonObject, item?: JsonObject | null): ToolState {
    const keys = toolKeys(event, item);
    let state = keys.map((key) => this.aliases.get(key)).find((candidate): candidate is ToolState => !!candidate);
    if (!state) {
      const rawCallId = stringValue(item?.call_id)
        ?? (item?.type === "tool_search_call" ? stringValue(item.id) : null)
        ?? stringValue(event.call_id)
        ?? "";
      state = {
        slot: this.calls.length,
        aliases: new Set(),
        callId: rawCallId ? this.ids.normalize(rawCallId) : "",
        name: toolName(item, event),
        type: item?.type === "custom_tool_call" || event.type === "response.custom_tool_call_input.delta" || event.type === "response.custom_tool_call_input.done"
          ? "custom_tool_call" : item?.type === "tool_search_call" ? "tool_search_call" : "function_call",
        payload: "",
        emittedLength: 0,
        announced: false,
      };
      this.calls.push(state);
    }
    for (const key of keys) {
      state.aliases.add(key);
      this.aliases.set(key, state);
    }
    const callId = stringValue(item?.call_id) ?? stringValue(event.call_id);
    const name = toolName(item, event);
    if (callId) state.callId = this.ids.normalize(callId);
    if (name) state.name = name;
    if (item?.type === "custom_tool_call") state.type = "custom_tool_call";
    if (item?.type === "tool_search_call") state.type = "tool_search_call";
    const full = toolPayload(item);
    if (full && state.payload.length === 0) state.payload = full;
    return state;
  }

  private maybeAnnounce(state: ToolState): JsonObject[] {
    if (state.announced || !state.name || !state.callId) return [];
    state.announced = true;
    return [
      ...this.roleChunks(),
      this.chunk({
        tool_calls: [{
          index: state.slot,
          id: state.callId,
          type: "function",
          function: { name: this.restoreName(state.name), arguments: "" },
        }],
      }, null),
    ];
  }

  private emitMissingPayload(state: ToolState, full: string): JsonObject[] {
    if (!state.announced || !full || state.emittedLength >= full.length) return [];
    const missing = full.startsWith(state.payload.slice(0, state.emittedLength))
      ? full.slice(state.emittedLength)
      : state.emittedLength === 0 ? full : "";
    if (!missing) return [];
    state.emittedLength += missing.length;
    return [this.chunk({ tool_calls: [{ index: state.slot, function: { arguments: missing } }] }, null)];
  }

  private restoreName(name: string): string {
    return this.options.reverseToolNames?.get(name) ?? name;
  }

  private chunk(delta: JsonObject, finishReasonValue: string | null): JsonObject {
    return {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReasonValue }],
    };
  }

  private usageChunk(): JsonObject {
    return {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [],
      usage: this.usage,
    };
  }
}

export function encodeSse(value: JsonObject): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
}

export function encodeDone(): Uint8Array {
  return new TextEncoder().encode("data: [DONE]\n\n");
}

function toolKeys(event: JsonObject, item?: JsonObject | null): string[] {
  const keys: string[] = [];
  const itemId = stringValue(item?.id) ?? stringValue(event.item_id);
  const callId = stringValue(item?.call_id) ?? stringValue(event.call_id);
  const outputIndex = typeof event.output_index === "number" ? event.output_index : null;
  if (itemId) keys.push(`item:${itemId}`);
  if (callId) keys.push(`call:${callId}`);
  if (outputIndex !== null) keys.push(`index:${outputIndex}`);
  return keys.length ? keys : [`anonymous:${crypto.randomUUID()}`];
}

function textItemKey(event: JsonObject, item?: JsonObject): string {
  const itemKey = stringValue(event.item_id) ?? stringValue(item?.id) ?? (typeof event.output_index === "number" ? `index:${event.output_index}` : "default");
  return `${itemKey}:content:${typeof event.content_index === "number" ? event.content_index : 0}`;
}

function reasoningItemKey(event: JsonObject): string {
  const item = stringValue(event.item_id) ?? (typeof event.output_index === "number" ? `index:${event.output_index}` : "default");
  if (String(event.type).includes("reasoning_text") || typeof event.content_index === "number") {
    return `${item}:content:${typeof event.content_index === "number" ? event.content_index : 0}`;
  }
  return `${item}:summary:${typeof event.summary_index === "number" ? event.summary_index : 0}`;
}

function isClientTool(item: JsonObject | null): item is JsonObject & { type: "function_call" | "custom_tool_call" | "tool_search_call" } {
  return item?.type === "function_call"
    || item?.type === "custom_tool_call"
    || (item?.type === "tool_search_call" && item.execution === "client");
}

function finishReason(response: JsonObject | null, fallback: string): string {
  if (response?.status === "incomplete") return "length";
  const details = asObject(response?.incomplete_details);
  if (details?.reason === "content_filter") return "content_filter";
  return fallback;
}

function usageFromResponse(response: JsonObject | null): Usage | null {
  const usage = asObject(response?.usage);
  if (!usage) return null;
  const prompt = numberValue(usage.input_tokens) ?? numberValue(usage.prompt_tokens) ?? 0;
  const completion = numberValue(usage.output_tokens) ?? numberValue(usage.completion_tokens) ?? 0;
  const total = numberValue(usage.total_tokens) ?? prompt + completion;
  const inputDetails = asObject(usage.input_tokens_details) ?? asObject(usage.prompt_tokens_details);
  const outputDetails = asObject(usage.output_tokens_details) ?? asObject(usage.completion_tokens_details);
  const cached = numberValue(inputDetails?.cached_tokens) ?? numberValue(usage.cached_tokens);
  const cacheWrite = numberValue(inputDetails?.cache_write_tokens)
    ?? numberValue(inputDetails?.cache_write_input_tokens)
    ?? numberValue(inputDetails?.cached_creation_tokens)
    ?? numberValue(usage.cache_write_tokens)
    ?? numberValue(usage.cache_write_input_tokens);
  const reasoning = numberValue(outputDetails?.reasoning_tokens) ?? numberValue(usage.reasoning_tokens);
  const result: Usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
  if (cached !== null || cacheWrite !== null) {
    result.prompt_tokens_details = {};
    if (cached !== null) result.prompt_tokens_details.cached_tokens = cached;
    if (cacheWrite !== null) result.prompt_tokens_details.cache_write_tokens = cacheWrite;
  }
  if (reasoning !== null) result.completion_tokens_details = { reasoning_tokens: reasoning };
  return result;
}

function outputItemKey(item: JsonObject, event: JsonObject): string {
  const id = stringValue(item.id);
  if (id) return `id:${id}`;
  const callId = stringValue(item.call_id);
  if (callId) return `${String(item.type)}:call:${callId}`;
  if (typeof event.output_index === "number") return `${String(item.type)}:index:${event.output_index}`;
  return `${String(item.type)}:${JSON.stringify(item)}`;
}

function toolName(item: JsonObject | null | undefined, event: JsonObject): string {
  if (item?.type === "tool_search_call") return "tool_search";
  const name = stringValue(item?.name) ?? stringValue(event.name) ?? "";
  const namespace = stringValue(item?.namespace);
  if (!namespace || name.startsWith(namespace)) return name;
  return namespace.endsWith("__") ? `${namespace}${name}` : `${namespace}__${name}`;
}

function toolPayload(item: JsonObject | null | undefined): string | null {
  if (!item) return null;
  const value = item.type === "custom_tool_call" ? item.input : item.arguments;
  if (typeof value === "string") return value;
  return value === undefined ? null : JSON.stringify(value);
}

function parseJsonOrString(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function extractError(event: JsonObject): string {
  const response = asObject(event.response);
  const error = asObject(response?.error) ?? asObject(event.error);
  return stringValue(error?.message) ?? stringValue(event.message) ?? `upstream ${String(event.type)} event`;
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
