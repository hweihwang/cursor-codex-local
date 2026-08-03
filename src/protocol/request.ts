import { createHash } from "node:crypto";
import { AppError } from "../errors.ts";
import { resolveModelVariant, resolvePublishedModelVariant, type PublishedModel } from "../models.ts";
import { isReasoningEffort, type JsonObject, type NormalizedRequest, type ReasoningEffort } from "../types.ts";
import { CODEX_ID_LIMIT, IdentifierMap, normalizeToolName, qualifyToolName } from "./ids.ts";
import { sanitizeReasoningItem } from "./reasoning.ts";

const ALLOWED_FIELDS = new Set([
  "model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls",
  "reasoning", "store", "stream", "include", "service_tier", "prompt_cache_key",
  "text", "client_metadata", "prompt_cache_options", "prompt_cache_retention",
]);
const GENERIC_RESPONSES_CONTROL_FIELDS = new Set([
  "max_output_tokens", "max_tool_calls", "metadata", "safety_identifier", "temperature",
  "top_logprobs", "top_p", "truncation", "user",
]);
const REASONING_SUMMARIES = new Set(["auto", "concise", "detailed", "none"]);
const REASONING_CONTEXTS = new Set(["auto", "current_turn", "all_turns"]);
const BUILT_IN_TOOL_TYPES = new Set(["web_search", "tool_search"]);
const GENERIC_RESPONSES_HOSTED_TOOL_TYPES = new Set([
  "apply_patch", "code_interpreter", "computer", "computer_use", "computer_use_preview",
  "file_search", "image_generation", "mcp", "shell", "web_search_preview",
]);
const MAX_CLIENT_METADATA_HEADER_BYTES = 32 * 1024;
export const CURSOR_TERMINAL_TOOL = "run_terminal_command_v2";
export const CURSOR_TERMINAL_NOTIFICATION_GUIDANCE =
  "For notify_on_output, omit it unless needed; when present, pattern must be non-empty and RE2-compatible (no lookaround or backreferences).";

export interface NormalizeOptions {
  installationId: string;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort | null;
  models?: readonly PublishedModel[];
  conversationIdentity?: string | null;
  injectNativeWebSearch?: boolean;
  requirePublishedModel?: boolean;
  publicModel?: string;
  upstreamModel?: string;
  selectedModel?: PublishedModel | null;
  fixedReasoningEffort?: ReasoningEffort | null;
  priority?: boolean;
  genericResponses?: boolean;
}

export function normalizeRequest(raw: JsonObject, options: NormalizeOptions): NormalizedRequest {
  const wantsStream = raw.stream === true;
  const streamOptions = asObject(raw.stream_options);
  const wantsUsage = streamOptions?.include_usage === true;
  const directResponses = Array.isArray(raw.input) && !Array.isArray(raw.messages);
  if (!directResponses && !Array.isArray(raw.messages)) {
    throw new AppError('request must contain an "input" or "messages" array', 400, "invalid_request_error");
  }

  const requestedPublicModel = options.publicModel
    ?? (typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : options.defaultModel);
  const fast = options.priority === true || (options.publicModel === undefined && requestedPublicModel.endsWith("-extra"));
  const selectedPublicModel = fast ? requestedPublicModel.slice(0, -6) : requestedPublicModel;
  if (options.models && options.requirePublishedModel && !resolvePublishedModelVariant(selectedPublicModel, options.models)) {
    throw new AppError(`Model name is not valid: "${selectedPublicModel}"`, 400, "invalid_request_error", "model_not_found");
  }
  const selectedVariant = options.models ? resolveModelVariant(selectedPublicModel, options.models) : undefined;
  const selectedModel = options.selectedModel ?? selectedVariant?.model;
  const publicModel = options.publicModel ?? selectedVariant?.publicId ?? selectedPublicModel;
  const upstreamModel = selectedModel?.slug ?? options.upstreamModel;
  if (!upstreamModel) {
    throw new AppError("request normalization requires an explicitly routed upstream model", 500, "server_error");
  }
  const toolNames = new IdentifierMap(normalizeToolName);
  const permitsInjectedTools = raw.tool_choice !== "none"
    && !(Array.isArray(raw.tools) && raw.tools.length === 0);
  const useNativeWebSearch = options.injectNativeWebSearch !== false
    && permitsInjectedTools
    && selectedModel?.supportsWebSearch === true;
  const suppressedClientWebSearchTools = useNativeWebSearch ? clientWebSearchDeclarationCount(raw.tools) : 0;
  const nativeWebSearch = addNativeWebSearch(
    normalizeTools(raw.tools, toolNames, useNativeWebSearch, options.genericResponses === true),
    selectedModel,
    useNativeWebSearch,
  );
  const tools = nativeWebSearch.tools;

  const out: JsonObject = {};
  if (directResponses) {
    for (const [key, value] of Object.entries(raw)) {
      if (ALLOWED_FIELDS.has(key) || (options.genericResponses && GENERIC_RESPONSES_CONTROL_FIELDS.has(key))) {
        out[key] = structuredClone(value);
      }
    }
    const lifted = liftInstructions(out.input, out.instructions);
    out.input = sanitizeInput(lifted.input, toolNames);
    out.instructions = lifted.instructions;
  } else {
    const converted = convertMessages(raw.messages as unknown[], raw.instructions, toolNames, tools);
    out.input = sanitizeInput(converted.input, toolNames);
    out.instructions = converted.instructions;
    if (raw.text !== undefined) out.text = structuredClone(raw.text);
    if (options.genericResponses) copyGenericResponsesControls(raw, out);
  }
  if (raw.client_metadata !== undefined) out.client_metadata = normalizeClientMetadata(raw.client_metadata);
  if (options.genericResponses) delete out.client_metadata;
  if (out.instructions === "") delete out.instructions;

  out.model = upstreamModel;
  out.store = false;
  out.stream = true;
  const promptCacheKey = normalizeCacheKey(firstNonEmptyString(
    raw.prompt_cache_key,
    options.conversationIdentity,
    clientIdentity(raw.client_metadata),
    raw.user,
  ) ?? derivedPromptCacheKey(options.installationId, publicModel, out.input));
  out.prompt_cache_key = promptCacheKey;
  if ((fast || raw.service_tier === "priority") && selectedModel && !selectedModel.supportsPriority) {
    throw new AppError(`priority service tier is not supported by ${publicModel}`, 400, "invalid_request_error");
  }
  if (fast || raw.service_tier === "priority") out.service_tier = "priority";
  else if (options.genericResponses && typeof raw.service_tier === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(raw.service_tier)) {
    out.service_tier = raw.service_tier;
  }
  else delete out.service_tier;

  const reasoning = asObject(raw.reasoning) ? { ...asObject(raw.reasoning)! } : {};
  const requestedEffort = reasoning.effort ?? raw.reasoning_effort;
  if (requestedEffort !== undefined && !isReasoningEffort(requestedEffort)) {
    throw new AppError(`unsupported reasoning effort: ${String(requestedEffort)}`, 400, "invalid_request_error");
  }
  const effortValue = options.fixedReasoningEffort ?? selectedVariant?.reasoningEffort ?? requestedEffort
    ?? (options.genericResponses ? undefined : options.defaultReasoningEffort ?? selectedModel?.defaultReasoningEffort ?? "medium");
  if (options.genericResponses) {
    if (effortValue !== undefined) reasoning.effort = effortValue;
    if (reasoning.summary !== undefined && (typeof reasoning.summary !== "string" || !REASONING_SUMMARIES.has(reasoning.summary))) {
      throw new AppError(`unsupported reasoning summary: ${String(reasoning.summary)}`, 400, "invalid_request_error");
    }
    if (reasoning.context !== undefined && (typeof reasoning.context !== "string" || !REASONING_CONTEXTS.has(reasoning.context))) {
      throw new AppError(`unsupported reasoning context: ${String(reasoning.context)}`, 400, "invalid_request_error");
    }
    if (Object.keys(reasoning).length > 0) out.reasoning = reasoning;
    else delete out.reasoning;
  } else {
    if (!isReasoningEffort(effortValue)) {
      throw new AppError(`unsupported reasoning effort: ${String(effortValue)}`, 400, "invalid_request_error");
    }
    if (selectedModel && !selectedModel.supportedReasoningEfforts.includes(effortValue)) {
      throw new AppError(
        `reasoning effort ${effortValue} is not supported by ${publicModel}; supported values: ${selectedModel.supportedReasoningEfforts.join(", ")}`,
        400,
        "invalid_request_error",
      );
    }
    reasoning.effort = effortValue;
    if (reasoning.summary === undefined) reasoning.summary = "concise";
    if (typeof reasoning.summary !== "string" || !REASONING_SUMMARIES.has(reasoning.summary)) {
      throw new AppError(`unsupported reasoning summary: ${String(reasoning.summary)}`, 400, "invalid_request_error");
    }
    if (reasoning.summary === "none" || selectedModel?.supportsReasoningSummary === false) delete reasoning.summary;
    if (reasoning.context !== undefined && (typeof reasoning.context !== "string" || !REASONING_CONTEXTS.has(reasoning.context))) {
      throw new AppError(`unsupported reasoning context: ${String(reasoning.context)}`, 400, "invalid_request_error");
    }
    if (selectedModel?.useResponsesLite) reasoning.context = "all_turns";
    out.reasoning = reasoning;
  }

  const summaryDelivery = streamOptions?.reasoning_summary_delivery;
  if (summaryDelivery !== undefined && summaryDelivery !== "sequential_cutoff") {
    throw new AppError(`unsupported reasoning summary delivery: ${String(summaryDelivery)}`, 400, "invalid_request_error");
  }
  if (summaryDelivery === "sequential_cutoff" && reasoning.summary !== undefined) {
    out.stream_options = { reasoning_summary_delivery: summaryDelivery };
  }

  normalizePromptCaching(raw, out, upstreamModel, options.genericResponses === true);

  const include = Array.isArray(raw.include) ? [...raw.include] : [];
  if (!include.includes("reasoning.encrypted_content")) include.push("reasoning.encrypted_content");
  out.include = include;

  if (tools.length > 0) {
    if (selectedModel && !selectedModel.supportsWebSearch && tools.some((tool) => tool.type === "web_search")) {
      throw new AppError(`web_search is not supported by ${publicModel}`, 400, "invalid_request_error");
    }
    out.tools = tools;
    const normalizedToolChoice = normalizeToolChoice(raw.tool_choice, toolNames, useNativeWebSearch);
    if (!options.genericResponses || normalizedToolChoice !== undefined) {
      out.tool_choice = normalizedToolChoice ?? "auto";
    }
    if (!options.genericResponses || typeof raw.parallel_tool_calls === "boolean") {
      out.parallel_tool_calls = selectedModel?.supportsParallelToolCalls === false
        ? false : typeof raw.parallel_tool_calls === "boolean" ? raw.parallel_tool_calls : true;
    }
  } else {
    delete out.tools;
    if (raw.tool_choice === "none") out.tool_choice = "none";
    else delete out.tool_choice;
    delete out.parallel_tool_calls;
  }

  normalizeInputCapabilities(out.input, selectedModel, publicModel);
  normalizeTextControls(out, selectedModel, publicModel);
  const hostedTools = tools.filter((tool) => tool.type === "web_search");
  if (selectedModel?.useResponsesLite) {
    if (out.tool_choice !== undefined && typeof out.tool_choice !== "string") {
      throw new AppError("Responses Lite does not support object-form tool_choice", 400, "invalid_request_error");
    }
    applyResponsesLite(out, tools.filter((tool) => tool.type !== "web_search"));
    if (hostedTools.length > 0) out.tools = hostedTools;
  }

  return {
    upstream: out,
    wantsStream,
    wantsUsage,
    publicModel,
    upstreamModel,
    promptCacheKey,
    reverseToolNames: toolNames.reverseMappings(),
    useResponsesLite: selectedModel?.useResponsesLite === true,
    sendResponsesLiteHeader: selectedModel?.useResponsesLite === true && hostedTools.length === 0,
    nativeWebSearchAvailable: hostedTools.length > 0,
    injectedWebSearch: nativeWebSearch.injected,
    suppressedClientWebSearchTools,
  };
}

function normalizeTools(
  raw: unknown,
  toolNames: IdentifierMap,
  suppressClientWebSearch = true,
  preserveGenericHostedTools = false,
): JsonObject[] {
  if (!Array.isArray(raw)) return [];
  const output: JsonObject[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index];
    const tool = asObject(value);
    if (!tool || typeof tool.type !== "string") {
      throw new AppError(`tools[${index}] must be an object with a type`, 400, "invalid_request_error");
    }
    if (tool.type === "function") {
      const nested = asObject(tool.function);
      const source = nested ?? tool;
      if (typeof source.name !== "string" || !source.name.trim()) {
        throw new AppError(`tools[${index}] function name is required`, 400, "invalid_request_error");
      }
      if (suppressClientWebSearch && isClientWebSearchName(source.name)) continue;
      const name = toolNames.normalize(source.name);
      const flattened: JsonObject = {
        type: "function",
        name,
        parameters: asObject(source.parameters) ?? { type: "object", properties: {} },
      };
      if (typeof source.description === "string") flattened.description = source.description;
      if (source.name === CURSOR_TERMINAL_TOOL) {
        flattened.description = `${typeof flattened.description === "string" ? `${flattened.description.trim()} ` : ""}${CURSOR_TERMINAL_NOTIFICATION_GUIDANCE}`;
      }
      if (typeof source.strict === "boolean") flattened.strict = source.strict;
      output.push(flattened);
      continue;
    }
    if (tool.type === "custom") {
      if (typeof tool.name !== "string" || !tool.name.trim()) {
        throw new AppError(`tools[${index}] custom tool name is required`, 400, "invalid_request_error");
      }
      if (suppressClientWebSearch && isClientWebSearchName(tool.name)) continue;
      const clone = structuredClone(tool);
      clone.name = toolNames.normalize(tool.name);
      output.push(clone);
      continue;
    }
    if (tool.type === "namespace") {
      if (typeof tool.name !== "string" || !tool.name.trim() || !Array.isArray(tool.tools)) {
        throw new AppError(`tools[${index}] namespace requires a name and tools array`, 400, "invalid_request_error");
      }
      const originalNamespace = tool.name;
      const namespace = toolNames.normalize(originalNamespace);
      for (const child of tool.tools) {
        if (asObject(child)?.type !== "function") {
          throw new AppError(`tools[${index}] namespace children must be function tools`, 400, "invalid_request_error");
        }
      }
      const retainedChildren = tool.tools.filter((child) => {
        if (!suppressClientWebSearch) return true;
        const candidate = asObject(child);
        const source = asObject(candidate?.function) ?? candidate;
        return typeof source?.name !== "string" || !isClientWebSearchName(source.name);
      });
      const children = normalizeTools(retainedChildren, toolNames, suppressClientWebSearch, preserveGenericHostedTools);
      for (let childIndex = 0; childIndex < retainedChildren.length; childIndex += 1) {
        const originalChild = asObject(retainedChildren[childIndex]);
        const normalizedChild = children[childIndex];
        const originalChildName = typeof originalChild?.name === "string"
          ? originalChild.name : typeof asObject(originalChild?.function)?.name === "string" ? asObject(originalChild?.function)!.name as string : null;
        if (!originalChildName || typeof normalizedChild?.name !== "string") continue;
        const originalQualified = qualifyToolName(originalNamespace, originalChildName);
        const normalizedQualified = qualifyToolName(namespace, normalizedChild.name);
        if (!toolNames.alias(originalQualified, normalizedQualified)) {
          throw new AppError(`tools[${index}] namespace creates an ambiguous qualified tool name`, 400, "invalid_request_error");
        }
      }
      if (children.length === 0) continue;
      const clone = structuredClone(tool);
      clone.name = namespace;
      if (typeof clone.description !== "string") clone.description = `Tools in the ${originalNamespace} namespace.`;
      clone.tools = children;
      output.push(clone);
      continue;
    }
    if (tool.type === "tool_search") {
      if (tool.execution !== "client" && tool.execution !== "server") {
        throw new AppError(`tools[${index}] tool_search execution must be client or server`, 400, "invalid_request_error");
      }
      if (typeof tool.description !== "string" || !asObject(tool.parameters)) {
        throw new AppError(`tools[${index}] tool_search requires description and parameters`, 400, "invalid_request_error");
      }
      output.push(structuredClone(tool));
      continue;
    }
    if (BUILT_IN_TOOL_TYPES.has(tool.type) || (preserveGenericHostedTools && GENERIC_RESPONSES_HOSTED_TOOL_TYPES.has(tool.type))) {
      output.push(structuredClone(tool));
      continue;
    }
    throw new AppError(`unsupported tool type: ${tool.type}`, 400, "invalid_request_error");
  }
  return output;
}

function addNativeWebSearch(
  tools: JsonObject[],
  model: PublishedModel | undefined,
  enabled: boolean,
): { tools: JsonObject[]; injected: boolean } {
  if (!enabled || !model?.supportsWebSearch || tools.some((tool) => tool.type === "web_search")) {
    return { tools, injected: false };
  }
  return { tools: [{ type: "web_search", external_web_access: true }, ...tools], injected: true };
}

function normalizeToolChoice(raw: unknown, toolNames: IdentifierMap, suppressClientWebSearch = true): unknown {
  if (typeof raw === "string") return raw;
  const choice = asObject(raw);
  if (!choice) return undefined;
  if (choice.type === "function") {
    const fn = asObject(choice.function);
    const original = typeof fn?.name === "string" ? fn.name : typeof choice.name === "string" ? choice.name : null;
    if (suppressClientWebSearch && original && isClientWebSearchName(original)) return "auto";
    if (original) return { type: "function", name: toolNames.normalize(original) };
  }
  if (choice.type === "custom" && typeof choice.name === "string") {
    if (suppressClientWebSearch && isClientWebSearchName(choice.name)) return "auto";
    return { ...choice, name: toolNames.normalize(choice.name) };
  }
  if (choice.type === "namespace" && typeof choice.name === "string") {
    return { ...choice, name: toolNames.normalize(choice.name) };
  }
  return structuredClone(choice);
}

function clientWebSearchDeclarationCount(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let count = 0;
  for (const value of raw) {
    const tool = asObject(value);
    if (!tool) continue;
    const source = asObject(tool.function) ?? tool;
    if (
      (tool.type === "function" || tool.type === "custom")
      && typeof source.name === "string"
      && isClientWebSearchName(source.name)
    ) count += 1;
    if (tool.type === "namespace") count += clientWebSearchDeclarationCount(tool.tools);
  }
  return count;
}

function isClientWebSearchName(value: string): boolean {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "") === "websearch";
}

function liftInstructions(input: unknown, existing: unknown): { input: unknown[]; instructions: string } {
  const instructions: string[] = typeof existing === "string" && existing.trim() ? [existing.trim()] : [];
  const remaining: unknown[] = [];
  for (const value of Array.isArray(input) ? input : []) {
    const item = asObject(value);
    if (item && (item.type === undefined || item.type === "message") && (item.role === "system" || item.role === "developer")) {
      const text = contentText(item.content);
      if (text) instructions.push(text);
    } else {
      remaining.push(value);
    }
  }
  return { input: remaining, instructions: instructions.join("\n\n") };
}

function convertMessages(
  rawMessages: unknown[],
  existingInstructions: unknown,
  toolNames: IdentifierMap,
  tools: JsonObject[],
): { input: JsonObject[]; instructions: string } {
  const instructions: string[] = typeof existingInstructions === "string" && existingInstructions.trim()
    ? [existingInstructions.trim()] : [];
  const customNames = new Set(tools.filter((tool) => tool.type === "custom").map((tool) => String(tool.name)));
  const calls = new Map<string, { type: "function_call" | "custom_tool_call" | "tool_search_call"; name: string; payload: string; item: JsonObject }>();
  const outputs = new Map<string, JsonObject>();
  const hasClientToolSearch = tools.some((tool) => tool.type === "tool_search" && tool.execution === "client");

  rawMessages.forEach((value, messageIndex) => {
    const message = asObject(value);
    if (!message) return;
    for (const item of responseItems(message)) {
      if (item.type === "tool_search_call" && item.execution === "client") {
        const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : null;
        if (!callId || calls.has(callId)) continue;
        const payload = stringOrJson(item.arguments);
        calls.set(callId, { type: "tool_search_call", name: "tool_search", payload, item: { ...item, call_id: callId } });
        continue;
      }
      if (item.type !== "function_call" && item.type !== "custom_tool_call") continue;
      if (typeof item.call_id !== "string" || typeof item.name !== "string" || calls.has(item.call_id)) continue;
      const custom = item.type === "custom_tool_call";
      const name = toolNames.normalizeWire(item.name);
      const payload = custom ? stringOrJson(item.input) : stringOrJson(item.arguments);
      calls.set(item.call_id, {
        type: item.type,
        name,
        payload,
        item: { ...item, name },
      });
    }
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      message.tool_calls.forEach((rawCall, callIndex) => {
        const call = asObject(rawCall);
        const fn = asObject(call?.function);
        if (!call || !fn || typeof fn.name !== "string") return;
        const id = typeof call.id === "string" && call.id ? call.id : `call_${messageIndex}_${callIndex}`;
        if (calls.has(id)) return;
        const name = toolNames.normalize(fn.name);
        const payload = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        const custom = customNames.has(name) || call.type === "custom";
        const toolSearch = hasClientToolSearch && fn.name === "tool_search";
        calls.set(id, {
          type: toolSearch ? "tool_search_call" : custom ? "custom_tool_call" : "function_call",
          name,
          payload,
          item: toolSearch
            ? { type: "tool_search_call", call_id: id, execution: "client", arguments: parseJsonOrString(payload) }
            : custom
            ? { type: "custom_tool_call", call_id: id, name, input: payload }
            : { type: "function_call", call_id: id, name, arguments: payload },
        });
      });
    }
    if (message.role === "tool" && typeof message.tool_call_id === "string" && !outputs.has(message.tool_call_id)) {
      outputs.set(message.tool_call_id, message);
    }
  });

  const validCalls = new Set([...calls.keys()].filter((id) => outputs.has(id)));
  const emittedOutputs = new Set<string>();
  const input: JsonObject[] = [];
  rawMessages.forEach((value, messageIndex) => {
    const message = asObject(value);
    if (!message || typeof message.role !== "string") return;
    if (message.role === "system" || message.role === "developer") {
      const text = contentText(message.content);
      if (text) instructions.push(text);
      return;
    }
    if (message.role === "tool") {
      const id = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
      const call = calls.get(id);
      if (!call || !validCalls.has(id) || emittedOutputs.has(id)) return;
      emittedOutputs.add(id);
      input.push(call.type === "tool_search_call"
        ? {
          type: "tool_search_output",
          call_id: id,
          status: "completed",
          execution: "client",
          tools: toolSearchTools(message.content),
        }
        : {
          type: call.type === "custom_tool_call" ? "custom_tool_call_output" : "function_call_output",
          call_id: id,
          output: toolOutput(message.content),
        });
      return;
    }
    if (message.role !== "user" && message.role !== "assistant") return;
    const returnedItems = message.role === "assistant" ? responseItems(message) : [];
    if (message.role === "assistant"
      && !returnedItems.some((item) => item.type === "reasoning")
      && typeof message.reasoning_content === "string"
      && message.reasoning_content) {
      input.push({ type: "reasoning", summary: [{ type: "summary_text", text: message.reasoning_content }] });
    }
    if (returnedItems.length > 0) {
      input.push(...returnedItems);
    }
    const hasReturnedMessage = returnedItems.some((item) => item.type === "message" && item.role === message.role);
    const content = hasReturnedMessage ? [] : toResponsesContent(message.content, message.role);
    if (message.role === "assistant" && content.length > 0) {
      const annotations = toResponsesAnnotations(message.annotations);
      if (annotations.length > 0) content[0]!.annotations = annotations;
    }
    if (content.length > 0) input.push({ type: "message", role: message.role, content });
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      const returnedCallIds = new Set(returnedItems.flatMap((item) => typeof item.call_id === "string" ? [item.call_id] : []));
      message.tool_calls.forEach((rawCall, callIndex) => {
        const callObject = asObject(rawCall);
        const id = typeof callObject?.id === "string" && callObject.id
          ? callObject.id : `call_${messageIndex}_${callIndex}`;
        const call = calls.get(id);
        if (call && validCalls.has(id) && !returnedCallIds.has(id)) input.push(call.item);
      });
    }
  });
  return { input, instructions: instructions.join("\n\n") };
}

function sanitizeInput(raw: unknown, toolNames: IdentifierMap): JsonObject[] {
  const items = Array.isArray(raw)
    ? raw.map((value) => asObject(value)).filter((item): item is JsonObject => !!item).map((item) => structuredClone(item))
    : [];
  const declared = new Map<string, "function_call_output" | "custom_tool_call_output" | "tool_search_output">();
  const outputs = new Set<string>();
  const emittedCalls = new Set<string>();
  items.forEach((item, index) => {
    if (item.type !== "function_call" && item.type !== "custom_tool_call" && !(item.type === "tool_search_call" && item.execution === "client")) return;
    if (typeof item.call_id !== "string" || !item.call_id) {
      item.call_id = typeof item.id === "string" && item.id ? item.id : `call_${index}`;
    }
    if (!declared.has(item.call_id as string)) {
      declared.set(
        item.call_id as string,
        item.type === "custom_tool_call" ? "custom_tool_call_output" : item.type === "tool_search_call" ? "tool_search_output" : "function_call_output",
      );
    }
  });
  const idMap = new IdentifierMap();
  const result: JsonObject[] = [];
  for (let item of items) {
    if (item.type === "reasoning") {
      if (typeof item.id === "string" && item.id.length > CODEX_ID_LIMIT) delete item.id;
      const reasoning = sanitizeReasoningItem(item);
      if (!reasoning) continue;
      item = reasoning;
    }
    if (item.type === "function_call" || item.type === "custom_tool_call" || (item.type === "tool_search_call" && item.execution === "client")) {
      const callId = item.call_id as string;
      if (emittedCalls.has(callId)) continue;
      emittedCalls.add(callId);
    }
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output" || (item.type === "tool_search_output" && item.execution === "client")) {
      if (typeof item.call_id !== "string" || !declared.has(item.call_id) || outputs.has(item.call_id)) continue;
      outputs.add(item.call_id);
      item.type = declared.get(item.call_id)!;
    }
    if (typeof item.id === "string") item.id = idMap.normalize(item.id);
    if (typeof item.call_id === "string") item.call_id = idMap.normalize(item.call_id);
    if ((item.type === "function_call" || item.type === "custom_tool_call") && typeof item.name === "string") {
      item.name = toolNames.normalizeWire(item.name);
    }
    result.push(item);
  }
  return result.filter((item) => {
    if ((item.type === "function_call" || item.type === "custom_tool_call" || (item.type === "tool_search_call" && item.execution === "client")) && typeof item.call_id === "string") {
      return outputs.has(idMap.original(item.call_id));
    }
    return true;
  });
}

function toResponsesContent(raw: unknown, role: string): JsonObject[] {
  const textType = role === "assistant" ? "output_text" : "input_text";
  if (typeof raw === "string") return raw ? [{ type: textType, text: raw }] : [];
  if (!Array.isArray(raw)) return [];
  const result: JsonObject[] = [];
  for (const value of raw) {
    const part = asObject(value);
    if (!part) continue;
    if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
      const text: JsonObject = { type: textType, text: part.text };
      if (part.prompt_cache_breakpoint !== undefined) text.prompt_cache_breakpoint = structuredClone(part.prompt_cache_breakpoint);
      result.push(text);
    } else if (role === "user" && part.type === "image_url") {
      const image = asObject(part.image_url);
      const url = typeof image?.url === "string" ? image.url : typeof part.image_url === "string" ? part.image_url : null;
      if (url) {
        const inputImage: JsonObject = { type: "input_image", image_url: url };
        const detail = image?.detail ?? part.detail;
        if (detail === "auto" || detail === "low" || detail === "high" || detail === "original") inputImage.detail = detail;
        result.push(inputImage);
      }
    } else if (role === "user" && (part.type === "input_file" || part.type === "file")) {
      const source = asObject(part.file) ?? part;
      const file: JsonObject = { type: "input_file" };
      for (const key of ["file_id", "file_data", "filename"]) {
        if (source[key] !== undefined) file[key] = structuredClone(source[key]);
      }
      if (file.file_id !== undefined || file.file_data !== undefined) result.push(file);
    } else if (role === "user" && part.type === "input_audio") {
      const audio = asObject(part.input_audio);
      const audioUrl = typeof part.audio_url === "string" ? part.audio_url
        : typeof audio?.audio_url === "string" ? audio.audio_url
          : typeof audio?.data === "string" ? audioDataUrl(audio.data, audio.format) : null;
      if (audioUrl) result.push({ type: "input_audio", audio_url: audioUrl });
    }
  }
  return result;
}

function toResponsesAnnotations(raw: unknown): JsonObject[] {
  if (!Array.isArray(raw)) return [];
  const annotations: JsonObject[] = [];
  for (const value of raw) {
    const annotation = asObject(value);
    if (annotation?.type !== "url_citation") continue;
    const citation = asObject(annotation.url_citation) ?? annotation;
    const urlValue = typeof citation.url === "string" ? citation.url : null;
    const start = typeof citation.start_index === "number" && Number.isInteger(citation.start_index) ? citation.start_index : null;
    const end = typeof citation.end_index === "number" && Number.isInteger(citation.end_index) ? citation.end_index : null;
    if (!urlValue || urlValue.length > 8 * 1024 || start === null || end === null || start < 0 || end < start) continue;
    try {
      const url = new URL(urlValue);
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) continue;
    } catch {
      continue;
    }
    annotations.push({
      type: "url_citation",
      start_index: start,
      end_index: end,
      ...(typeof citation.title === "string" ? { title: citation.title.slice(0, 4 * 1024) } : {}),
      url: urlValue,
    });
  }
  return annotations;
}

function contentText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  return raw.map((value) => {
    const item = asObject(value);
    return typeof item?.text === "string" ? item.text : "";
  }).join("");
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function clientIdentity(raw: unknown): string | null {
  const metadata = asObject(raw);
  const turnMetadata = parseMetadataObject(metadata?.["x-codex-turn-metadata"]);
  return firstNonEmptyString(
    metadata?.thread_id,
    metadata?.conversation_id,
    turnMetadata?.thread_id,
    turnMetadata?.session_id,
    metadata?.session_id,
    metadata?.["x-codex-window-id"],
  );
}

function parseMetadataObject(value: unknown): JsonObject | null {
  if (typeof value !== "string" || value.length > MAX_CLIENT_METADATA_HEADER_BYTES) return null;
  try {
    return asObject(JSON.parse(value));
  } catch {
    return null;
  }
}

function normalizeClientMetadata(raw: unknown): JsonObject {
  const metadata = asObject(raw);
  if (!metadata) throw new AppError("client_metadata must be an object", 400, "invalid_request_error");
  const output: JsonObject = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value === "string") output[key] = value;
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) output[key] = String(value);
    else throw new AppError(`client_metadata.${key} must be a string, boolean, or finite number`, 400, "invalid_request_error");
  }
  const asciiJson = JSON.stringify(output).replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (Buffer.byteLength(asciiJson) > MAX_CLIENT_METADATA_HEADER_BYTES) {
    throw new AppError("client_metadata is too large", 400, "invalid_request_error");
  }
  return output;
}

function derivedPromptCacheKey(installationId: string, model: string, input: unknown): string {
  const firstUser = Array.isArray(input)
    ? input.find((value) => asObject(value)?.role === "user")
    : null;
  return createHash("sha256")
    .update(JSON.stringify({ installationId, model, firstUser }))
    .digest("hex");
}

function normalizeCacheKey(value: string): string {
  return value.length <= 256 && /^[\x20-\x7e]+$/.test(value)
    ? value
    : createHash("sha256").update(value).digest("hex");
}

function normalizePromptCaching(raw: JsonObject, out: JsonObject, upstreamModel: string, genericResponses: boolean): void {
  const supportsBreakpoints = modelSupportsPromptCacheBreakpoints(upstreamModel);
  const breakpoints = promptCacheBreakpoints(out.input);
  delete out.prompt_cache_options;
  delete out.prompt_cache_retention;
  if (genericResponses) {
    if (raw.prompt_cache_options !== undefined) out.prompt_cache_options = structuredClone(raw.prompt_cache_options);
    if (raw.prompt_cache_retention !== undefined) out.prompt_cache_retention = structuredClone(raw.prompt_cache_retention);
    return;
  }
  if (raw.prompt_cache_options !== undefined) {
    const options = asObject(raw.prompt_cache_options);
    if (!options) throw new AppError("prompt_cache_options must be an object", 400, "invalid_request_error");
    for (const key of Object.keys(options)) {
      if (key !== "mode" && key !== "ttl") throw new AppError(`unsupported prompt_cache_options field: ${key}`, 400, "invalid_request_error");
    }
    if (options.mode !== undefined && options.mode !== "implicit" && options.mode !== "explicit") {
      throw new AppError(`unsupported prompt cache mode: ${String(options.mode)}`, 400, "invalid_request_error");
    }
    if (options.ttl !== undefined && options.ttl !== "30m") {
      throw new AppError(`unsupported prompt cache ttl: ${String(options.ttl)}`, 400, "invalid_request_error");
    }
    if (!supportsBreakpoints && options.mode === "explicit") {
      throw new AppError(`prompt_cache_options is not supported by ${upstreamModel}`, 400, "invalid_request_error");
    }
    if (supportsBreakpoints) out.prompt_cache_options = structuredClone(options);
  }
  if (raw.prompt_cache_retention !== undefined) {
    if (supportsBreakpoints) {
      throw new AppError(`prompt_cache_retention is deprecated for ${upstreamModel}; use prompt_cache_options`, 400, "invalid_request_error");
    }
    if (raw.prompt_cache_retention !== "24h" && raw.prompt_cache_retention !== "in_memory") {
      throw new AppError(`unsupported prompt cache retention: ${String(raw.prompt_cache_retention)}`, 400, "invalid_request_error");
    }
    if (/^gpt-5\.5(?:-|$)/.test(upstreamModel) && raw.prompt_cache_retention !== "24h") {
      throw new AppError(`${upstreamModel} only supports 24h prompt cache retention`, 400, "invalid_request_error");
    }
    out.prompt_cache_retention = raw.prompt_cache_retention;
  }
  if (breakpoints.length > 0 && !supportsBreakpoints) {
    throw new AppError(`prompt_cache_breakpoint is not supported by ${upstreamModel}`, 400, "invalid_request_error");
  }
  for (const breakpoint of breakpoints) {
    const marker = asObject(breakpoint);
    if (!marker || marker.mode !== "explicit" || Object.keys(marker).some((key) => key !== "mode")) {
      throw new AppError('prompt_cache_breakpoint must be {"mode":"explicit"}', 400, "invalid_request_error");
    }
  }
}

function copyGenericResponsesControls(raw: JsonObject, out: JsonObject): void {
  for (const field of GENERIC_RESPONSES_CONTROL_FIELDS) {
    if (raw[field] !== undefined) out[field] = structuredClone(raw[field]);
  }
}

function promptCacheBreakpoints(input: unknown): unknown[] {
  if (!Array.isArray(input)) return [];
  const result: unknown[] = [];
  for (const value of input) {
    const item = asObject(value);
    if (!item || !Array.isArray(item.content)) continue;
    for (const rawPart of item.content) {
      const part = asObject(rawPart);
      if (part && part.prompt_cache_breakpoint !== undefined) result.push(part.prompt_cache_breakpoint);
    }
  }
  return result;
}

function modelSupportsPromptCacheBreakpoints(model: string): boolean {
  const match = /^gpt-(\d+)\.(\d+)/.exec(model);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 5 || (major === 5 && minor >= 6);
}

function normalizeInputCapabilities(input: unknown, model: PublishedModel | undefined, publicModel: string): void {
  if (!model) return;
  if (!model.inputModalities.includes("image") && hasInputPart(input, "input_image")) {
    throw new AppError(`image input is not supported by ${publicModel}`, 400, "invalid_request_error");
  }
  if (!model.inputModalities.includes("audio") && hasInputPart(input, "input_audio")) {
    throw new AppError(`audio input is not supported by ${publicModel}`, 400, "invalid_request_error");
  }
  if (model.supportsImageDetailOriginal || !Array.isArray(input)) return;
  for (const value of input) {
    const item = asObject(value);
    for (const part of objectParts(item?.content)) {
      if (part.type === "input_image" && part.detail === "original") delete part.detail;
    }
    for (const part of objectParts(item?.output)) {
      if (part.type === "input_image" && part.detail === "original") part.detail = "high";
    }
  }
}

function hasInputPart(input: unknown, type: "input_image" | "input_audio"): boolean {
  if (!Array.isArray(input)) return false;
  return input.some((value) => {
    const item = asObject(value);
    return [...objectParts(item?.content), ...objectParts(item?.output)].some((part) => part.type === type);
  });
}

function objectParts(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(asObject).filter((part): part is JsonObject => !!part) : [];
}

function normalizeTextControls(out: JsonObject, model: PublishedModel | undefined, publicModel: string): void {
  const existing = out.text;
  const text = existing === undefined ? {} : asObject(existing);
  if (!text) throw new AppError("text must be an object", 400, "invalid_request_error");
  const verbosity = text.verbosity;
  if (verbosity !== undefined && verbosity !== "low" && verbosity !== "medium" && verbosity !== "high") {
    throw new AppError(`unsupported text verbosity: ${String(verbosity)}`, 400, "invalid_request_error");
  }
  if (verbosity !== undefined && model && !model.supportVerbosity) {
    throw new AppError(`text verbosity is not supported by ${publicModel}`, 400, "invalid_request_error");
  }
  if (verbosity === undefined && model?.supportVerbosity && model.defaultVerbosity) text.verbosity = model.defaultVerbosity;
  if (Object.keys(text).length > 0) out.text = text;
  else delete out.text;
}

function applyResponsesLite(out: JsonObject, tools: JsonObject[]): void {
  const input = Array.isArray(out.input) ? out.input : [];
  stripImageDetails(input);
  const prefix: JsonObject[] = [{ type: "additional_tools", role: "developer", tools: structuredClone(tools) }];
  if (typeof out.instructions === "string" && out.instructions) {
    prefix.push({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: out.instructions }],
    });
  }
  out.input = [...prefix, ...input];
  delete out.instructions;
  delete out.tools;
  if (out.tool_choice === undefined) out.tool_choice = "auto";
  out.parallel_tool_calls = false;
}

function stripImageDetails(input: unknown[]): void {
  for (const value of input) {
    const item = asObject(value);
    for (const part of [...objectParts(item?.content), ...objectParts(item?.output)]) {
      if (part.type === "input_image") delete part.detail;
    }
  }
}

function responseItems(message: JsonObject): JsonObject[] {
  return Array.isArray(message.response_items)
    ? message.response_items.map(asObject).filter((item): item is JsonObject => !!item).map((item) => structuredClone(item))
    : [];
}

function stringOrJson(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? {});
}

function parseJsonOrString(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function toolSearchTools(value: unknown): unknown[] {
  const text = contentText(value);
  const parsed = parseJsonOrString(text);
  if (Array.isArray(parsed)) return parsed;
  const object = asObject(parsed);
  return Array.isArray(object?.tools) ? object.tools : [];
}

function toolOutput(value: unknown): unknown {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return JSON.stringify(value ?? "");
  return value.map(toolOutputPart);
}

function toolOutputPart(value: unknown): JsonObject {
  const part = asObject(value);
  if (!part) return { type: "input_text", text: typeof value === "string" ? value : JSON.stringify(value) };
  const metadata = asObject(part._meta);
  if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
    return metadata?.["codex/encryptedContent"] === true
      ? { type: "encrypted_content", encrypted_content: part.text }
      : { type: "input_text", text: part.text };
  }
  if ((part.type === "image_url" || part.type === "input_image") && (part.image_url !== undefined || part.url !== undefined)) {
    const image = asObject(part.image_url);
    const imageUrl = typeof image?.url === "string" ? image.url
      : typeof part.image_url === "string" ? part.image_url
        : typeof part.url === "string" ? part.url : null;
    if (imageUrl) {
      const output: JsonObject = { type: "input_image", image_url: imageUrl };
      const detail = image?.detail ?? part.detail;
      output.detail = detail === "auto" || detail === "low" || detail === "high" || detail === "original" ? detail : "high";
      return output;
    }
  }
  if (part.type === "image" && typeof part.data === "string") {
    const output: JsonObject = { type: "input_image", image_url: mediaDataUrl(part.data, part.mimeType ?? part.mime_type) };
    const detail = metadata?.["codex/imageDetail"];
    output.detail = detail === "auto" || detail === "low" || detail === "high" || detail === "original" ? detail : "high";
    return output;
  }
  if (part.type === "input_audio") {
    const audio = asObject(part.input_audio);
    const audioUrl = typeof part.audio_url === "string" ? part.audio_url
      : typeof audio?.audio_url === "string" ? audio.audio_url
        : typeof audio?.data === "string" ? audioDataUrl(audio.data, audio.format) : null;
    if (audioUrl) return { type: "input_audio", audio_url: audioUrl };
  }
  if (part.type === "audio" && typeof part.data === "string") {
    return { type: "input_audio", audio_url: mediaDataUrl(part.data, part.mimeType ?? part.mime_type) };
  }
  if (part.type === "encrypted_content" && typeof part.encrypted_content === "string") {
    return { type: "encrypted_content", encrypted_content: part.encrypted_content };
  }
  return { type: "input_text", text: JSON.stringify(value) };
}

function audioDataUrl(data: string, format: unknown): string {
  if (data.startsWith("data:")) return data;
  const mime = format === "wav" ? "audio/wav" : format === "mp3" ? "audio/mpeg" : "application/octet-stream";
  return `data:${mime};base64,${data}`;
}

function mediaDataUrl(data: string, rawMime: unknown): string {
  if (data.startsWith("data:")) return data;
  const mime = typeof rawMime === "string" && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(rawMime)
    ? rawMime : "application/octet-stream";
  return `data:${mime};base64,${data}`;
}
