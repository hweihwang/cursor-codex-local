import { IdentifierMap, normalizeToolName, qualifyToolName } from "./protocol/ids.ts";
import { CURSOR_TERMINAL_NOTIFICATION_GUIDANCE, CURSOR_TERMINAL_TOOL } from "./protocol/request.ts";
import { repairCursorToolPayload } from "./protocol/response.ts";
import type { JsonObject } from "./types.ts";

/**
 * Down-converts Cursor's Responses-shaped (or plain Chat) requests into a strict
 * OpenAI Chat Completions body for ClinePass, and maps the streamed Chat chunks
 * back into the hybrid shape Cursor's Codex harness round-trips (reasoning_content,
 * restored tool names, terminal response_items).
 */

export interface ClinePassConversion {
  body: JsonObject;
  reverseToolNames: Map<string, string>;
  /** Normalized names of `custom` grammar tools emulated as { input: string } functions. */
  customToolNames: Set<string>;
}

export type ChatConversionProfile = "standard" | "kimi_preserved_thinking";

const PASSTHROUGH_FIELDS = new Set([
  "temperature", "top_p", "max_tokens", "max_completion_tokens", "stop", "parallel_tool_calls",
]);
const KIMI_REASONING_EFFORTS: Record<string, string> = {
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
};

export function toChatCompletionsRequest(
  raw: JsonObject,
  profile: ChatConversionProfile = "kimi_preserved_thinking",
): ClinePassConversion {
  const toolNames = new IdentifierMap(normalizeToolName);
  const customToolNames = new Set<string>();
  const tools = convertTools(raw.tools, toolNames, customToolNames);
  const responsesMode = Array.isArray(raw.input) && !Array.isArray(raw.messages);
  if (responsesMode) collectToolSearchOutputTools(raw.input, tools, toolNames, customToolNames);
  const messages = responsesMode
    ? responsesToChatMessages(raw.input, raw.instructions, toolNames, customToolNames)
    : chatHistoryMessages(Array.isArray(raw.messages) ? raw.messages : [], raw.instructions, toolNames, customToolNames);
  if (profile === "kimi_preserved_thinking") backfillToolCallReasoningPlaceholders(messages);
  else for (const message of messages) delete message.reasoning_content;

  const body: JsonObject = { messages };
  if (tools.length > 0) {
    body.tools = tools;
    const toolChoice = convertToolChoice(raw.tool_choice, toolNames);
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
  }
  if (raw.stream !== undefined) body.stream = raw.stream === true;
  const streamOptions = asObject(raw.stream_options);
  if (streamOptions?.include_usage === true) body.stream_options = { include_usage: true };
  for (const key of Object.keys(raw)) {
    if (PASSTHROUGH_FIELDS.has(key)) body[key] = structuredClone(raw[key]);
  }
  const reasoning = asObject(raw.reasoning);
  const effort = reasoning?.effort ?? raw.reasoning_effort;
  if (profile === "kimi_preserved_thinking" && typeof effort === "string" && KIMI_REASONING_EFFORTS[effort]) {
    body.reasoning_effort = KIMI_REASONING_EFFORTS[effort];
  }
  return { body, reverseToolNames: toolNames.reverseMappings(), customToolNames };
}

function convertTools(raw: unknown, toolNames: IdentifierMap, customToolNames: Set<string>): JsonObject[] {
  if (!Array.isArray(raw)) return [];
  const output: JsonObject[] = [];
  const seen = new Set<string>();
  const pushFunction = (source: JsonObject, name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const parameters = asObject(source.parameters);
    const fn: JsonObject = {
      name,
      parameters: parameters
        ? { ...structuredClone(parameters), type: typeof parameters.type === "string" ? parameters.type : "object" }
        : { type: "object", properties: {} },
    };
    if (typeof source.description === "string") fn.description = source.description;
    if (name === CURSOR_TERMINAL_TOOL) {
      fn.description = `${typeof fn.description === "string" ? `${fn.description.trim()} ` : ""}${CURSOR_TERMINAL_NOTIFICATION_GUIDANCE}`;
    }
    if (typeof source.strict === "boolean") fn.strict = source.strict;
    output.push({ type: "function", function: fn });
  };
  const convert = (tool: JsonObject, namespace: string | null): void => {
    if (tool.type === "function") {
      const source = asObject(tool.function) ?? tool;
      if (typeof source.name !== "string" || !source.name.trim()) return;
      const original = namespace ? qualifyToolName(namespace, source.name) : source.name;
      pushFunction(source, toolNames.normalize(original));
      return;
    }
    if (tool.type === "custom" && typeof tool.name === "string" && tool.name.trim()) {
      const name = toolNames.normalize(tool.name);
      if (seen.has(name)) return;
      seen.add(name);
      customToolNames.add(name);
      output.push({
        type: "function",
        function: {
          name,
          description: `Original tool definition:\n\`\`\`json\n${JSON.stringify(tool)}\n\`\`\``,
          parameters: {
            type: "object",
            properties: {
              input: {
                type: "string",
                description: "Raw string input for the original custom tool. Preserve formatting exactly and follow the original tool definition embedded in the description.",
              },
            },
            required: ["input"],
            additionalProperties: false,
          },
        },
      });
      return;
    }
    if (tool.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
      for (const child of tool.tools) {
        const childTool = asObject(child);
        if (childTool) convert(childTool, tool.name);
      }
      return;
    }
    if (tool.type === "tool_search" && tool.execution === "client") {
      const parameters = asObject(tool.parameters);
      if (!parameters) return;
      const name = toolNames.normalize("tool_search");
      if (seen.has(name)) return;
      seen.add(name);
      output.push({
        type: "function",
        function: {
          name,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          parameters: structuredClone(parameters),
        },
      });
      return;
    }
    // Hosted-only tools (web_search, server tool_search) are dropped; Cursor's own
    // client WebSearch function declaration above is retained for this provider.
  };
  for (const value of raw) {
    const tool = asObject(value);
    if (tool && typeof tool.type === "string") convert(tool, null);
  }
  return output;
}

/** Dynamically loaded tools from prior tool_search rounds must stay declared. */
function collectToolSearchOutputTools(
  input: unknown,
  tools: JsonObject[],
  toolNames: IdentifierMap,
  customToolNames: Set<string>,
): void {
  if (!Array.isArray(input)) return;
  const existing = new Set(tools.map((tool) => String(asObject(tool.function)?.name)));
  for (const value of input) {
    const item = asObject(value);
    if (item?.type !== "tool_search_output" || !Array.isArray(item.tools)) continue;
    const harvested = convertTools(item.tools, toolNames, customToolNames);
    for (const tool of harvested) {
      const name = String(asObject(tool.function)?.name);
      if (existing.has(name)) continue;
      existing.add(name);
      tools.push(tool);
    }
  }
}

function convertToolChoice(raw: unknown, toolNames: IdentifierMap): unknown {
  if (typeof raw === "string") return raw === "required" || raw === "auto" || raw === "none" ? raw : undefined;
  const choice = asObject(raw);
  if (!choice) return undefined;
  if (choice.type === "function") {
    const fn = asObject(choice.function);
    const name = typeof fn?.name === "string" ? fn.name : typeof choice.name === "string" ? choice.name : null;
    if (name) return { type: "function", function: { name: toolNames.normalizeWire(name) } };
  }
  if (choice.type === "custom" && typeof choice.name === "string") {
    return { type: "function", function: { name: toolNames.normalizeWire(choice.name) } };
  }
  return undefined;
}

interface AssistantSegment {
  reasoning: string[];
  content: string[];
  calls: JsonObject[];
}

function emptySegment(): AssistantSegment {
  return { reasoning: [], content: [], calls: [] };
}

function segmentMessage(segment: AssistantSegment): JsonObject | null {
  if (segment.reasoning.length === 0 && segment.content.length === 0 && segment.calls.length === 0) return null;
  const message: JsonObject = { role: "assistant", content: segment.content.length ? segment.content.join("") : null };
  if (segment.reasoning.length) message.reasoning_content = segment.reasoning.join("\n\n");
  if (segment.calls.length) message.tool_calls = segment.calls;
  return message;
}

function responsesToChatMessages(
  input: unknown,
  instructions: unknown,
  toolNames: IdentifierMap,
  customToolNames: Set<string>,
): JsonObject[] {
  const system: string[] = typeof instructions === "string" && instructions.trim() ? [instructions.trim()] : [];
  const messages: JsonObject[] = [];
  const pendingImages: string[] = [];
  let segment = emptySegment();
  const flush = (): void => {
    const reasoningOnly = segment.reasoning.length > 0 && segment.content.length === 0 && segment.calls.length === 0;
    if (reasoningOnly) {
      // Thinking never crosses a turn boundary and never forms a lone assistant
      // message; attach leftover reasoning to the previous assistant message.
      const previous = [...messages].reverse().find((message) => message.role === "assistant");
      if (previous) {
        const text = segment.reasoning.join("\n\n");
        previous.reasoning_content = typeof previous.reasoning_content === "string" && previous.reasoning_content
          ? `${previous.reasoning_content}\n\n${text}`
          : text;
      }
      segment = emptySegment();
      return;
    }
    const message = segmentMessage(segment);
    if (message) messages.push(message);
    segment = emptySegment();
  };
  const flushImages = (): void => {
    if (pendingImages.length === 0) return;
    messages.push(toolImagesMessage(pendingImages));
    pendingImages.length = 0;
  };
  for (const value of Array.isArray(input) ? input : []) {
    const item = asObject(value);
    if (!item) continue;
    const type = typeof item.type === "string" ? item.type : "message";
    if (type === "message") {
      const role = item.role;
      if (role === "system" || role === "developer") {
        const text = contentText(item.content);
        if (text) system.push(text);
        continue;
      }
      if (role === "user") {
        flush();
        flushImages();
        messages.push({ role: "user", content: chatUserContent(item.content) });
        continue;
      }
      if (role === "assistant") {
        flushImages();
        const text = contentText(item.content);
        if (text) segment.content.push(text);
        continue;
      }
      continue;
    }
    if (type === "reasoning") {
      flushImages();
      const text = reasoningItemText(item);
      if (text) segment.reasoning.push(text);
      continue;
    }
    if (type === "function_call" || type === "custom_tool_call" || (type === "tool_search_call" && item.execution === "client")) {
      flushImages();
      const call = assistantToolCall(item, toolNames, customToolNames);
      if (call) segment.calls.push(call);
      continue;
    }
    if (type === "function_call_output" || type === "custom_tool_call_output" || (type === "tool_search_output" && item.execution === "client")) {
      flush();
      pendingImages.push(...pushToolOutput(messages, item));
      continue;
    }
    // Hosted-only history items (web_search_call, server tool_search) are dropped.
  }
  flush();
  flushImages();
  const output: JsonObject[] = [];
  if (system.length) output.push({ role: "system", content: system.join("\n\n") });
  output.push(...messages);
  return output;
}

function chatHistoryMessages(
  rawMessages: unknown[],
  instructions: unknown,
  toolNames: IdentifierMap,
  customToolNames: Set<string>,
): JsonObject[] {
  const system: string[] = typeof instructions === "string" && instructions.trim() ? [instructions.trim()] : [];
  const messages: JsonObject[] = [];
  const pendingImages: string[] = [];
  const flushImages = (): void => {
    if (pendingImages.length === 0) return;
    messages.push(toolImagesMessage(pendingImages));
    pendingImages.length = 0;
  };
  for (const value of rawMessages) {
    const message = asObject(value);
    if (!message || typeof message.role !== "string") continue;
    if (message.role === "system" || message.role === "developer") {
      const text = contentText(message.content);
      if (text) system.push(text);
      continue;
    }
    if (message.role === "user") {
      flushImages();
      messages.push({ role: "user", content: chatUserContent(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      flushImages();
      const converted: JsonObject = { role: "assistant", content: null };
      const text = contentText(message.content);
      if (text) converted.content = text;
      const reasoning = typeof message.reasoning_content === "string" && message.reasoning_content
        ? message.reasoning_content
        : reasoningFromResponseItems(message.response_items);
      if (reasoning) converted.reasoning_content = reasoning;
      const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : callsFromResponseItems(message.response_items);
      const toolCalls = rawCalls.flatMap((rawCall: unknown, callIndex: number) => {
        const call = asObject(rawCall);
        const fn = asObject(call?.function);
        if (!call || !fn || typeof fn.name !== "string") return [];
        const id = typeof call.id === "string" && call.id ? call.id : `call_${messages.length}_${callIndex}`;
        const normalized = toolNames.normalizeWire(fn.name);
        const payload = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        return [{
          id,
          type: "function",
          function: { name: normalized, arguments: emulatedArguments(normalized, payload, customToolNames) },
        }];
      });
      if (toolCalls.length) converted.tool_calls = toolCalls;
      if (converted.content === null && !converted.reasoning_content && !converted.tool_calls) continue;
      messages.push(converted);
      continue;
    }
    if (message.role === "tool" && typeof message.tool_call_id === "string") {
      const content = toolOutputText(message.content);
      messages.push({ role: "tool", tool_call_id: message.tool_call_id, content: content.text });
      pendingImages.push(...content.images);
      continue;
    }
  }
  flushImages();
  const output: JsonObject[] = [];
  if (system.length) output.push({ role: "system", content: system.join("\n\n") });
  output.push(...messages);
  return output;
}

/** Moonshot rejects assistant tool-call messages without non-empty reasoning_content. */
function backfillToolCallReasoningPlaceholders(messages: JsonObject[]): void {
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    if (typeof message.reasoning_content === "string" && message.reasoning_content.trim()) continue;
    message.reasoning_content = "tool call";
  }
}

function assistantToolCall(item: JsonObject, toolNames: IdentifierMap, customToolNames: Set<string>): JsonObject | null {
  const callId = typeof item.call_id === "string" && item.call_id
    ? item.call_id
    : typeof item.id === "string" && item.id ? item.id : null;
  if (!callId) return null;
  if (item.type === "tool_search_call") {
    return {
      id: callId,
      type: "function",
      function: {
        name: toolNames.normalizeWire("tool_search"),
        arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
      },
    };
  }
  const name = typeof item.name === "string" ? item.name : null;
  if (!name) return null;
  const normalized = toolNames.normalizeWire(name);
  const rawPayload = item.type === "custom_tool_call" ? item.input : item.arguments;
  const payload = typeof rawPayload === "string" ? rawPayload : JSON.stringify(rawPayload ?? "");
  return {
    id: callId,
    type: "function",
    function: { name: normalized, arguments: emulatedArguments(normalized, payload, customToolNames) },
  };
}

/** Custom grammar tools are declared to Kimi as { input: string } functions; re-wrap raw payloads. */
function emulatedArguments(normalizedName: string, payload: string, customToolNames: Set<string>): string {
  if (!customToolNames.has(normalizedName)) return payload;
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (asObject(parsed) && typeof (parsed as JsonObject).input === "string") return payload;
  } catch {
    // Raw payloads are expected for custom tools.
  }
  return JSON.stringify({ input: payload });
}

function pushToolOutput(messages: JsonObject[], item: JsonObject): string[] {
  const callId = typeof item.call_id === "string" ? item.call_id : null;
  if (!callId) return [];
  if (item.type === "tool_search_output") {
    const tools = Array.isArray(item.tools) ? item.tools : [];
    messages.push({ role: "tool", tool_call_id: callId, content: JSON.stringify({ tools }) });
    return [];
  }
  const content = toolOutputText(item.output);
  messages.push({ role: "tool", tool_call_id: callId, content: content.text });
  return content.images;
}

function toolImagesMessage(images: string[]): JsonObject {
  return {
    role: "user",
    content: [
      { type: "text", text: "Image content from the previous tool result:" },
      ...images.map((url) => ({ type: "image_url", image_url: { url } })),
    ],
  };
}

function chatUserContent(raw: unknown): unknown {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return contentText(raw);
  const parts: JsonObject[] = [];
  for (const value of raw) {
    const part = asObject(value);
    if (!part) continue;
    if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "image_url" || part.type === "input_image") {
      const url = imageUrl(part);
      if (url) parts.push({ type: "image_url", image_url: { url } });
      continue;
    }
    if (part.type === "input_file" || part.type === "file") {
      const file = asObject(part.file) ?? part;
      const reference: JsonObject = {};
      for (const key of ["file_id", "file_data", "filename"]) {
        if (file[key] !== undefined) reference[key] = structuredClone(file[key]);
      }
      if (reference.file_id !== undefined || reference.file_data !== undefined) {
        parts.push({ type: "file", file: reference });
      }
      continue;
    }
    if (part.type === "input_audio") {
      parts.push(structuredClone(part));
    }
  }
  if (parts.length === 0) return "";
  if (parts.every((part) => part.type === "text")) return parts.map((part) => part.text as string).join("");
  return parts;
}

function toolOutputText(raw: unknown): { text: string; images: string[] } {
  const images: string[] = [];
  if (typeof raw === "string") return { text: raw, images };
  if (!Array.isArray(raw)) return { text: typeof raw === "string" ? raw : JSON.stringify(raw ?? ""), images };
  const texts: string[] = [];
  for (const value of raw) {
    const part = asObject(value);
    if (!part) {
      if (typeof value === "string") texts.push(value);
      continue;
    }
    if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
      texts.push(part.text);
      continue;
    }
    if (part.type === "image_url" || part.type === "input_image" || part.type === "image") {
      const url = imageUrl(part);
      if (url) images.push(url);
      continue;
    }
    // encrypted_content and unknown parts cannot be replayed to this provider.
  }
  return { text: texts.join(""), images };
}

function imageUrl(part: JsonObject): string | null {
  const image = asObject(part.image_url);
  if (typeof image?.url === "string" && image.url) return image.url;
  if (typeof part.image_url === "string" && part.image_url) return part.image_url;
  if (typeof part.url === "string" && part.url) return part.url;
  if (typeof part.data === "string" && part.data.startsWith("data:")) return part.data;
  return null;
}

function reasoningItemText(item: JsonObject): string {
  const texts: string[] = [];
  for (const list of [item.summary, item.content]) {
    if (!Array.isArray(list)) continue;
    for (const value of list) {
      const part = asObject(value);
      if (typeof part?.text === "string" && part.text) texts.push(part.text);
    }
  }
  return texts.join("\n\n");
}

function reasoningFromResponseItems(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const texts: string[] = [];
  for (const value of raw) {
    const item = asObject(value);
    if (item?.type !== "reasoning") continue;
    const text = reasoningItemText(item);
    if (text) texts.push(text);
  }
  return texts.length ? texts.join("\n\n") : null;
}

function callsFromResponseItems(raw: unknown): JsonObject[] {
  if (!Array.isArray(raw)) return [];
  const calls: JsonObject[] = [];
  for (const value of raw) {
    const item = asObject(value);
    if (!item) continue;
    if (item.type !== "function_call" && item.type !== "custom_tool_call") continue;
    if (typeof item.call_id !== "string" || typeof item.name !== "string") continue;
    const payload = item.type === "custom_tool_call" ? item.input : item.arguments;
    calls.push({
      id: item.call_id,
      type: "function",
      function: { name: item.name, arguments: typeof payload === "string" ? payload : JSON.stringify(payload ?? "") },
    });
  }
  return calls;
}

function contentText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  return raw.map((value) => {
    const part = asObject(value);
    return typeof part?.text === "string" ? part.text : "";
  }).join("");
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

interface MappedCall {
  index: number;
  id: string;
  name: string;
  arguments: string;
  payloadEmitted: boolean;
}

export interface ChunkMapperOptions {
  publicModel: string;
  reverseToolNames: Map<string, string>;
  customToolNames: Set<string>;
}

/**
 * Stateful mapper for upstream Chat chunks: rewrites the model id, normalizes
 * reasoning deltas to `reasoning_content`, restores original tool names, buffers
 * emulated custom-tool and Cursor-terminal payloads, and appends terminal
 * `response_items` so Cursor's harness round-trips typed history.
 */
export class ChatChunkMapper {
  private readonly calls = new Map<number, MappedCall>();
  private text = "";
  private reasoning = "";
  private finished = false;

  constructor(private readonly options: ChunkMapperOptions) {}

  consume(rawChunk: JsonObject): JsonObject[] {
    const chunk = structuredClone(rawChunk);
    chunk.model = this.options.publicModel;
    const prefix: JsonObject[] = [];
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    let emptied = choices.length > 0;
    for (const choiceValue of choices) {
      const choice = asObject(choiceValue);
      const delta = asObject(choice?.delta);
      if (!choice || !delta) {
        emptied = false;
        continue;
      }
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        this.reasoning += delta.reasoning_content;
      } else if (typeof delta.reasoning === "string" && delta.reasoning) {
        delta.reasoning_content = delta.reasoning;
        this.reasoning += delta.reasoning;
      }
      delete delta.reasoning;
      if (typeof delta.content === "string") this.text += delta.content;
      this.mapToolCallDeltas(delta);
      if (choice.finish_reason) {
        this.finished = true;
        prefix.push(...this.bufferedPayloadChunks());
        const items = this.responseItems();
        if (items.length) delta.response_items = items;
      }
      if (Object.keys(delta).length > 0 || choice.finish_reason) emptied = false;
    }
    if (emptied) return prefix;
    return [...prefix, chunk];
  }

  /** Terminal chunks for a stream that ended without a finish_reason chunk. */
  finish(): JsonObject[] {
    if (this.finished) return [];
    this.finished = true;
    const output = this.bufferedPayloadChunks();
    const delta: JsonObject = {};
    const items = this.responseItems();
    if (items.length) delta.response_items = items;
    output.push({
      object: "chat.completion.chunk",
      model: this.options.publicModel,
      choices: [{ index: 0, delta, finish_reason: this.calls.size > 0 ? "tool_calls" : "stop" }],
    });
    return output;
  }

  telemetryItems(): JsonObject[] {
    return structuredClone(this.responseItems());
  }

  private restoreName(name: string): string {
    return this.options.reverseToolNames.get(name) ?? name;
  }

  private mapToolCallDeltas(delta: JsonObject): void {
    if (!Array.isArray(delta.tool_calls)) return;
    const kept: JsonObject[] = [];
    for (const value of delta.tool_calls) {
      const toolCall = asObject(value);
      if (!toolCall) continue;
      const index = typeof toolCall.index === "number" ? toolCall.index : 0;
      const fn = asObject(toolCall.function);
      let call = this.calls.get(index);
      if (!call) {
        call = { index, id: "", name: "", arguments: "", payloadEmitted: false };
        this.calls.set(index, call);
      }
      if (typeof toolCall.id === "string" && toolCall.id) call.id = toolCall.id;
      if (fn && typeof fn.name === "string" && fn.name) {
        call.name = fn.name;
        fn.name = this.restoreName(fn.name);
      }
      if (fn && typeof fn.arguments === "string") call.arguments += fn.arguments;
      if (!this.isBuffered(call)) {
        kept.push(toolCall);
        continue;
      }
      // Buffered calls announce id/name but stream no arguments.
      if (fn) delete fn.arguments;
      if (typeof toolCall.id === "string" || (fn && Object.keys(fn).length > 0)) kept.push(toolCall);
    }
    if (kept.length > 0) delta.tool_calls = kept;
    else delete delta.tool_calls;
  }

  private isBuffered(call: MappedCall): boolean {
    return !!call.name && (this.options.customToolNames.has(call.name) || this.restoreName(call.name) === CURSOR_TERMINAL_TOOL);
  }

  private bufferedPayloadChunks(): JsonObject[] {
    const output: JsonObject[] = [];
    for (const call of this.sortedCalls()) {
      if (!this.isBuffered(call) || call.payloadEmitted) continue;
      call.payloadEmitted = true;
      const payload = this.finalPayload(call);
      if (!payload) continue;
      output.push({
        object: "chat.completion.chunk",
        model: this.options.publicModel,
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: call.index, function: { arguments: payload } }] },
          finish_reason: null,
        }],
      });
    }
    return output;
  }

  private finalPayload(call: MappedCall): string {
    if (this.options.customToolNames.has(call.name)) return unwrapEmulatedInput(call.arguments);
    return repairCursorToolPayload(this.restoreName(call.name), call.arguments);
  }

  private sortedCalls(): MappedCall[] {
    return [...this.calls.values()].sort((left, right) => left.index - right.index);
  }

  private responseItems(): JsonObject[] {
    const items: JsonObject[] = [];
    if (this.reasoning) {
      items.push({ type: "reasoning", summary: [{ type: "summary_text", text: this.reasoning }] });
    }
    if (this.text) {
      items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: this.text }] });
    }
    for (const call of this.sortedCalls()) {
      if (!call.id || !call.name) continue;
      if (this.options.customToolNames.has(call.name)) {
        items.push({ type: "custom_tool_call", call_id: call.id, name: this.restoreName(call.name), input: unwrapEmulatedInput(call.arguments) });
        continue;
      }
      if (call.name === "tool_search") {
        items.push({ type: "tool_search_call", call_id: call.id, execution: "client", arguments: parseJsonOrObject(call.arguments) });
        continue;
      }
      items.push({
        type: "function_call",
        call_id: call.id,
        name: this.restoreName(call.name),
        arguments: this.restoreName(call.name) === CURSOR_TERMINAL_TOOL
          ? repairCursorToolPayload(this.restoreName(call.name), call.arguments)
          : call.arguments,
      });
    }
    return items;
  }
}

/** Non-streaming counterpart of ChatChunkMapper. */
export function mapChatCompletionResponse(completion: JsonObject, options: ChunkMapperOptions): JsonObject {
  const mapped = structuredClone(completion);
  mapped.model = options.publicModel;
  const choices = Array.isArray(mapped.choices) ? mapped.choices : [];
  for (const choiceValue of choices) {
    const choice = asObject(choiceValue);
    const message = asObject(choice?.message);
    if (!choice || !message) continue;
    if (typeof message.reasoning_content !== "string" && typeof message.reasoning === "string") {
      message.reasoning_content = message.reasoning;
    }
    delete message.reasoning;
    const items: JsonObject[] = [];
    if (typeof message.reasoning_content === "string" && message.reasoning_content) {
      items.push({ type: "reasoning", summary: [{ type: "summary_text", text: message.reasoning_content }] });
    }
    if (typeof message.content === "string" && message.content) {
      items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: message.content }] });
    }
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls as unknown[] : [];
    for (const value of rawCalls) {
      const call = asObject(value);
      const fn = asObject(call?.function);
      if (!call || !fn || typeof call.id !== "string" || typeof fn.name !== "string") continue;
      const payload = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? "");
      if (options.customToolNames.has(fn.name)) {
        items.push({ type: "custom_tool_call", call_id: call.id, name: options.reverseToolNames.get(fn.name) ?? fn.name, input: unwrapEmulatedInput(payload) });
      } else if (fn.name === "tool_search") {
        items.push({ type: "tool_search_call", call_id: call.id, execution: "client", arguments: parseJsonOrObject(payload) });
      } else {
        const restored = options.reverseToolNames.get(fn.name) ?? fn.name;
        items.push({
          type: "function_call",
          call_id: call.id,
          name: restored,
          arguments: restored === CURSOR_TERMINAL_TOOL ? repairCursorToolPayload(restored, payload) : payload,
        });
      }
    }
    if (rawCalls.length) {
      message.tool_calls = rawCalls.flatMap((value) => {
        const call = asObject(value);
        const fn = asObject(call?.function);
        if (!call || !fn || typeof fn.name !== "string") return [];
        const restored = options.reverseToolNames.get(fn.name) ?? fn.name;
        const payload = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? "");
        const final = options.customToolNames.has(fn.name)
          ? unwrapEmulatedInput(payload)
          : repairCursorToolPayload(restored, payload);
        return [{ ...call, function: { ...fn, name: restored, arguments: final } }];
      });
    }
    if (items.length) message.response_items = items;
  }
  return mapped;
}

function unwrapEmulatedInput(payload: string): string {
  try {
    const input = asObject(JSON.parse(payload) as unknown)?.input;
    if (typeof input === "string") return input;
  } catch {
    // Fall through to the raw payload.
  }
  return payload;
}

function parseJsonOrObject(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}
