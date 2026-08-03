import { AppError } from "../errors.ts";
import type { JsonObject, Usage } from "../types.ts";
import { IdentifierMap, qualifyToolName } from "./ids.ts";

const CURSOR_TERMINAL_TOOL = "run_terminal_command_v2";

interface ToolState {
  slot: number;
  aliases: Set<string>;
  callId: string;
  name: string;
  type: "function_call" | "custom_tool_call" | "tool_search_call";
  payload: string;
  emittedPayload: string;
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
  private readonly refusalParts: string[] = [];
  private readonly reasoningDeltaItems = new Set<string>();
  private readonly reasoningParts: string[] = [];
  private lastReasoningKey: string | null = null;
  private readonly outputItemIndexes = new Map<string, number>();
  private readonly outputItems: JsonObject[] = [];
  private readonly annotations: JsonObject[] = [];
  private readonly annotationKeys = new Set<string>();
  private readonly emittedAnnotationKeys = new Set<string>();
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
        return this.textDelta(event);
      case "response.refusal.delta":
        return this.refusalDelta(event);
      case "response.output_text.done":
        return this.textDone(event);
      case "response.output_text.annotation.added":
        return this.annotationAdded(event);
      case "response.refusal.done":
        return this.refusalDone(event);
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
        throw responseEventError(event);
      default:
        return [];
    }
  }

  assertTerminal(): void {
    if (!this.terminal) throw new AppError("upstream stream ended before a terminal response event", 502, "upstream_protocol_error", null, null, true);
    if (
      this.finishReason === "stop"
      && this.responseItems().length === 0
      && this.reasoningParts.length === 0
      && this.annotations.length === 0
    ) {
      throw new AppError("upstream response contained no output", 502, "upstream_protocol_error", "empty_response", null, true);
    }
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
    if (this.refusalParts.length) message.refusal = this.refusalParts.join("");
    if (toolCalls.length) message.tool_calls = toolCalls;
    if (this.reasoningParts.length) message.reasoning_content = this.reasoningParts.join("");
    if (this.annotations.length) message.annotations = this.annotations.map((annotation) => structuredClone(annotation));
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

  usageDetails(): Usage | null {
    return this.usage ? structuredClone(this.usage) : null;
  }

  urlCitationCount(): number {
    return this.annotations.length;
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

  private refusalDelta(event: JsonObject): JsonObject[] {
    const delta = stringValue(event.delta);
    if (!delta) return [];
    const key = textItemKey(event);
    this.textDeltaItems.add(key);
    return this.appendRefusal(delta);
  }

  private refusalDone(event: JsonObject): JsonObject[] {
    const key = textItemKey(event);
    if (this.textDeltaItems.has(key)) return [];
    const refusal = stringValue(event.refusal) ?? stringValue(event.text);
    if (!refusal) return [];
    this.textDeltaItems.add(key);
    return this.appendRefusal(refusal);
  }

  private appendRefusal(refusal: string): JsonObject[] {
    this.textParts.push(refusal);
    this.refusalParts.push(refusal);
    return [...this.roleChunks(), this.chunk({ content: refusal, refusal }, null)];
  }

  private reasoningDelta(event: JsonObject): JsonObject[] {
    const delta = stringValue(event.delta);
    if (!delta) return [];
    const key = reasoningItemKey(event);
    this.reasoningDeltaItems.add(key);
    const text = this.appendReasoning(key, delta);
    return [...this.roleChunks(), this.chunk({ reasoning_content: text }, null)];
  }

  private reasoningDone(event: JsonObject): JsonObject[] {
    const key = reasoningItemKey(event);
    if (this.reasoningDeltaItems.has(key)) return [];
    const text = stringValue(event.text);
    if (!text) return [];
    this.reasoningDeltaItems.add(key);
    const section = this.appendReasoning(key, text);
    return [...this.roleChunks(), this.chunk({ reasoning_content: section }, null)];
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
    if (this.shouldBufferToolPayload(state)) return [];
    if (!state.announced) return [];
    state.emittedPayload += delta;
    return [this.chunk({ tool_calls: [{ index: state.slot, function: { arguments: delta } }] }, null)];
  }

  private toolPayloadDone(event: JsonObject): JsonObject[] {
    const state = this.ensureTool(event);
    const full = eventToolPayload(event);
    this.finalizeToolPayload(state, full ?? state.payload);
    const chunks = this.maybeAnnounce(state);
    return [...chunks, ...this.emitMissingPayload(state, state.payload)];
  }

  private itemDone(event: JsonObject): JsonObject[] {
    const item = asObject(event.item);
    if (!item) return [];
    this.rememberOutputItem(item, event);
    if (isClientTool(item)) {
      const state = this.ensureTool(event, item);
      if (!state.callId) state.callId = this.ids.normalize(stringValue(item.id) ?? `call_${state.slot}`);
      const full = toolPayload(item);
      this.finalizeToolPayload(state, full ?? state.payload);
      const chunks = this.maybeAnnounce(state);
      return [...chunks, ...this.emitMissingPayload(state, state.payload)];
    }
    if (item.type === "reasoning") return this.reasoningItemFallback(item, event);
    if (item.type === "message") return [...this.messageFallback(item, event), ...this.pendingAnnotationChunks()];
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
    const pendingAnnotations = this.takePendingAnnotations();
    if (pendingAnnotations.length) terminalDelta.annotations = pendingAnnotations;
    chunks.push(...this.roleChunks(), this.chunk(terminalDelta, this.finishReason));
    if (this.options.wantsUsage && this.usage) chunks.push(this.usageChunk());
    return chunks;
  }

  private messageFallback(item: JsonObject, event: JsonObject): JsonObject[] {
    const content = Array.isArray(item.content) ? item.content : [];
    const chunks: JsonObject[] = [];
    for (let index = 0; index < content.length; index += 1) {
      const part = asObject(content[index]);
      const refusal = stringValue(part?.refusal);
      const text = stringValue(part?.text);
      const key = textItemKey({ ...event, item_id: item.id, content_index: index }, item);
      if ((!text && !refusal) || this.textDeltaItems.has(key)) continue;
      this.textDeltaItems.add(key);
      if (refusal) {
        chunks.push(...this.appendRefusal(refusal));
        continue;
      }
      if (!text) continue;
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
      const section = this.appendReasoning(key, text);
      chunks.push(...this.roleChunks(), this.chunk({ reasoning_content: section }, null));
    }
    const content = Array.isArray(item.content) ? item.content : [];
    for (let index = 0; index < content.length; index += 1) {
      const part = asObject(content[index]);
      const text = stringValue(part?.text);
      const key = reasoningItemKey({ ...keyedEvent, content_index: index, type: "response.reasoning_text.done" });
      if (!text || this.reasoningDeltaItems.has(key)) continue;
      this.reasoningDeltaItems.add(key);
      const section = this.appendReasoning(key, text);
      chunks.push(...this.roleChunks(), this.chunk({ reasoning_content: section }, null));
    }
    return chunks;
  }

  private rememberOutputItem(item: JsonObject, event: JsonObject): void {
    const key = outputItemKey(item, event);
    const clone = structuredClone(item);
    if (clone.type === "tool_search_call" && clone.execution === "client" && typeof clone.call_id !== "string" && typeof clone.id === "string") clone.call_id = clone.id;
    if (isClientTool(clone) && typeof clone.call_id === "string") clone.call_id = this.ids.normalize(clone.call_id);
    if (clone.type === "function_call" && typeof clone.name === "string") {
      const payload = toolPayload(clone);
      if (payload !== null) clone.arguments = repairCursorToolPayload(this.restoreName(clone.name), payload);
    }
    if (clone.type === "message") this.rememberMessageAnnotations(clone);
    const existingIndex = this.outputItemIndexes.get(key);
    if (existingIndex !== undefined) {
      if (isClientTool(clone)) this.outputItems[existingIndex] = clone;
      return;
    }
    this.outputItemIndexes.set(key, this.outputItems.length);
    this.outputItems.push(clone);
  }

  private annotationAdded(event: JsonObject): JsonObject[] {
    const annotation = normalizeChatAnnotation(asObject(event.annotation));
    if (!annotation) return [];
    const key = JSON.stringify(annotation);
    if (!this.annotationKeys.has(key)) {
      this.annotationKeys.add(key);
      this.annotations.push(annotation);
    }
    if (this.emittedAnnotationKeys.has(key)) return [];
    this.emittedAnnotationKeys.add(key);
    return [...this.roleChunks(), this.chunk({ annotations: [structuredClone(annotation)] }, null)];
  }

  private rememberMessageAnnotations(message: JsonObject): void {
    for (const rawPart of Array.isArray(message.content) ? message.content : []) {
      const part = asObject(rawPart);
      for (const rawAnnotation of Array.isArray(part?.annotations) ? part.annotations : []) {
        const annotation = normalizeChatAnnotation(asObject(rawAnnotation));
        if (!annotation) continue;
        const key = JSON.stringify(annotation);
        if (this.annotationKeys.has(key)) continue;
        this.annotationKeys.add(key);
        this.annotations.push(annotation);
      }
    }
  }

  private pendingAnnotationChunks(): JsonObject[] {
    const annotations = this.takePendingAnnotations();
    return annotations.length ? [...this.roleChunks(), this.chunk({ annotations }, null)] : [];
  }

  private takePendingAnnotations(): JsonObject[] {
    const pending: JsonObject[] = [];
    for (const annotation of this.annotations) {
      const key = JSON.stringify(annotation);
      if (this.emittedAnnotationKeys.has(key)) continue;
      this.emittedAnnotationKeys.add(key);
      pending.push(structuredClone(annotation));
    }
    return pending;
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
        emittedPayload: "",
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
    if (!state.announced || !full || state.emittedPayload.length >= full.length) return [];
    const missing = full.startsWith(state.emittedPayload) ? full.slice(state.emittedPayload.length) : "";
    if (!missing) return [];
    state.emittedPayload += missing;
    return [this.chunk({ tool_calls: [{ index: state.slot, function: { arguments: missing } }] }, null)];
  }

  private restoreName(name: string): string {
    return this.options.reverseToolNames?.get(name) ?? name;
  }

  private shouldBufferToolPayload(state: ToolState): boolean {
    return state.type === "function_call" && this.restoreName(state.name) === CURSOR_TERMINAL_TOOL;
  }

  private finalizeToolPayload(state: ToolState, full: string): void {
    state.payload = this.shouldBufferToolPayload(state)
      ? repairCursorToolPayload(this.restoreName(state.name), full)
      : full;
  }

  private appendReasoning(key: string, text: string): string {
    const previousKey = this.reasoningParts.length > 0 ? this.lastReasoningKey : null;
    const separator = previousKey !== null && previousKey !== key ? "\n\n" : "";
    this.lastReasoningKey = key;
    this.reasoningParts.push(`${separator}${text}`);
    return `${separator}${text}`;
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
  const details = asObject(response?.incomplete_details);
  if (details?.reason === "content_filter") return "content_filter";
  if (response?.status === "incomplete") return "length";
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

function normalizeChatAnnotation(value: JsonObject | null): JsonObject | null {
  if (value?.type !== "url_citation") return null;
  const citation = asObject(value.url_citation) ?? value;
  const urlValue = stringValue(citation.url);
  const start = integerValue(citation.start_index);
  const end = integerValue(citation.end_index);
  if (!urlValue || urlValue.length > 8 * 1024 || start === null || end === null || start < 0 || end < start) return null;
  try {
    const url = new URL(urlValue);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
  } catch {
    return null;
  }
  const title = stringValue(citation.title);
  return {
    type: "url_citation",
    url_citation: {
      start_index: start,
      end_index: end,
      ...(title ? { title: title.slice(0, 4 * 1024) } : {}),
      url: urlValue,
    },
  };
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
  return namespace ? qualifyToolName(namespace, name) : name;
}

function toolPayload(item: JsonObject | null | undefined): string | null {
  if (!item) return null;
  const value = item.type === "custom_tool_call" ? item.input : item.arguments;
  if (typeof value === "string") return value;
  return value === undefined ? null : JSON.stringify(value);
}

function eventToolPayload(event: JsonObject): string | null {
  const value = event.arguments ?? event.input;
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

export function repairCursorToolPayload(name: string, payload: string): string {
  if (name !== CURSOR_TERMINAL_TOOL) return payload;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return payload;
  }
  const input = asObject(parsed);
  if (!input || !Object.hasOwn(input, "notify_on_output")) return payload;
  const notification = asObject(input.notify_on_output);
  if (notification && cursorNotificationPatternIsSafe(notification.pattern)) return payload;
  const repaired = structuredClone(input);
  delete repaired.notify_on_output;
  return JSON.stringify(repaired);
}

function cursorNotificationPatternIsSafe(value: unknown): boolean {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 500) return false;
  if (value.includes("(?") || /\\(?:[1-9]|k[<{'])/.test(value)) return false;
  try {
    void new RegExp(value, "m");
    return true;
  } catch {
    return false;
  }
}

export function responseEventError(event: JsonObject): AppError {
  const response = asObject(event.response);
  const error = asObject(response?.error) ?? asObject(event.error);
  const message = stringValue(error?.message) ?? stringValue(event.message) ?? `upstream ${String(event.type)} event`;
  const code = stringValue(error?.code) ?? stringValue(event.code);
  const status = integerValue(event.status) ?? integerValue(event.status_code) ?? integerValue(error?.status);
  const classification = `${code ?? ""} ${stringValue(error?.type) ?? ""} ${message}`.toLowerCase();
  const retryAfterMs = errorRetryAfterMs(error);

  if (code === "websocket_connection_limit_reached") {
    return new AppError(message, status ?? 400, "upstream_error", code, retryAfterMs, true);
  }

  if (/(context[_ -]?(window|length)|maximum context|max_tokens)/.test(classification)) {
    return new AppError(message, 400, "invalid_request_error", code ?? "context_length_exceeded");
  }
  if (/(usage[_ -]?limit|quota|rate[_ -]?limit|too many requests)/.test(classification) || status === 402 || status === 429) {
    return new AppError(message, status === 402 ? 402 : 429, "rate_limit_error", code ?? "rate_limit_exceeded", retryAfterMs, true);
  }
  if (/(unauthori[sz]ed|authentication|invalid[_ -]?token)/.test(classification) || status === 401 || status === 403) {
    return new AppError(message, status === 403 ? 403 : 401, "authentication_error", code);
  }
  if (/(invalid_prompt|bio_policy|cyber[_ -]?policy|content[_ -]?policy)/.test(classification)) {
    return new AppError(message, 400, "invalid_request_error", code);
  }
  if (/(server[_ -]?overloaded|overloaded|temporarily unavailable)/.test(classification) || (status !== null && status >= 500)) {
    return new AppError(message, status !== null && status >= 500 ? status : 503, "server_error", code, retryAfterMs, true);
  }
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 425) {
    return new AppError(message, status, "invalid_request_error", code, retryAfterMs, false);
  }
  const retryable = event.type === "response.failed" || event.type === "response.cancelled" || (status !== null && (status === 408 || status === 409 || status === 425));
  return new AppError(message, status !== null && status >= 400 && status <= 599 ? status : 502, "upstream_error", code, retryAfterMs, retryable);
}

function errorRetryAfterMs(error: JsonObject | null): number | null {
  const maximumDelay = Number.MAX_SAFE_INTEGER - Date.now();
  const milliseconds = numberValue(error?.retry_after_ms);
  if (milliseconds !== null && milliseconds >= 0) return Math.min(milliseconds, maximumDelay);
  const seconds = numberValue(error?.retry_after);
  if (seconds !== null && seconds >= 0) return Math.min(seconds * 1_000, maximumDelay);
  const resetsAt = numberValue(error?.resets_at);
  if (resetsAt !== null) return Math.min(Math.max(0, resetsAt * 1_000 - Date.now()), maximumDelay);
  return null;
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

function integerValue(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}
