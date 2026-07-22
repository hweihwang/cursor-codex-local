import { CodexAuth } from "../src/auth/codex-auth.ts";
import { ConversationStateStore } from "../src/conversation-state.ts";
import { Logger } from "../src/log.ts";
import { loadModels } from "../src/models.ts";
import { createRequestHandler } from "../src/server.ts";
import type { JsonObject } from "../src/types.ts";
import { CodexUpstream, type UpstreamRequest, type UpstreamTransport } from "../src/upstream.ts";

interface RecordShape {
  inputTypes: string[];
  toolTypes: string[];
  reasoningItems: number;
  promptCacheOptions: boolean;
  streamOptions: boolean;
  turnState: boolean;
  responseTurnState: boolean;
  outputTypes: string[];
  reasoningEncrypted: boolean[];
  responseReasoningItems: number;
  eventShapes: string[];
  sessionId: string | null;
  turnId: string | null;
  toolChoice: unknown;
}

const records: RecordShape[] = [];
const physical: Array<{ promptCacheOptions: boolean; status: number }> = [];
const actual = new CodexUpstream(new CodexAuth(), async (input, init) => {
  const body = typeof init?.body === "string" ? asObject(safeJson(init.body)) : null;
  const response = await fetch(input, init);
  physical.push({ promptCacheOptions: !!body?.prompt_cache_options, status: response.status });
  return response;
});
const recording: UpstreamTransport = {
  async start(request: UpstreamRequest): Promise<Response> {
    const input = Array.isArray(request.body.input) ? request.body.input as JsonObject[] : [];
    const liteTools = input.map((item) => item.type === "additional_tools" && Array.isArray(item.tools) ? item.tools as JsonObject[] : []).find((items) => items.length > 0);
    const tools = Array.isArray(request.body.tools) ? request.body.tools as JsonObject[] : liteTools ?? [];
    const metadata = asObject(request.body.client_metadata);
    const record: RecordShape = {
      inputTypes: input.map((item) => String(item.type ?? `message:${String(item.role ?? "-")}`)),
      toolTypes: tools.map((tool) => String(tool.type ?? "unknown")),
      reasoningItems: input.filter((item) => item.type === "reasoning" && typeof item.encrypted_content === "string").length,
      promptCacheOptions: !!request.body.prompt_cache_options,
      streamOptions: !!request.body.stream_options,
      turnState: !!request.turnState,
      responseTurnState: false,
      outputTypes: [],
      reasoningEncrypted: [],
      responseReasoningItems: 0,
      eventShapes: [],
      sessionId: typeof metadata?.session_id === "string" ? metadata.session_id : null,
      turnId: typeof metadata?.turn_id === "string" ? metadata.turn_id : null,
      toolChoice: request.body.tool_choice,
    };
    records.push(record);
    const response = await actual.start(request);
    record.responseTurnState = !!response.headers.get("x-codex-turn-state");
    const wire = await response.clone().text();
    for (const line of wire.split(/\r?\n/)) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const event = asObject(safeJson(line.slice(6)));
      const item = asObject(event?.item);
      if (typeof event?.type === "string") {
        record.eventShapes.push([
          event.type,
          typeof event.item_id === "string" ? `item=${event.item_id.slice(0, 8)}` : "",
          typeof event.output_index === "number" ? `out=${event.output_index}` : "",
          typeof event.content_index === "number" ? `content=${event.content_index}` : "",
          typeof item?.id === "string" ? `done=${item.id.slice(0, 8)}` : "",
          typeof item?.type === "string" ? `type=${item.type}` : "",
        ].filter(Boolean).join(":"));
      }
      if (typeof item?.type !== "string") continue;
      record.outputTypes.push(item.type);
      if (item.type === "reasoning") {
        const encrypted = typeof item.encrypted_content === "string";
        record.reasoningEncrypted.push(encrypted);
        if (event?.type === "response.output_item.done" && encrypted) record.responseReasoningItems += 1;
      }
    }
    return response;
  },
};

const models = await loadModels();
const model = models.find((item) => item.slug === "gpt-5.6-sol");
if (!model) throw new Error("gpt-5.6-sol is unavailable");
const handler = createRequestHandler({
  config: {
    host: "127.0.0.1",
    port: 0,
    tunnel: false,
    defaultModel: model.publicId,
    defaultReasoningEffort: null,
    verbose: false,
  },
  proxyKey: "live-test-key",
  installationId: crypto.randomUUID(),
  models,
  upstream: recording,
  logger: new Logger(false),
  state: new ConversationStateStore(),
});

const user = `ccl-live-${crypto.randomUUID()}`;
const tools = [{
  type: "function",
  function: {
    name: "echo_value",
    description: "Return a supplied value",
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    },
    strict: true,
  },
}];
const common = {
  model: model.publicId,
  user,
  tools,
  reasoning: { effort: "high", summary: "auto" },
  stream: true,
  stream_options: { include_usage: true, reasoning_summary_delivery: "sequential_cutoff" },
  prompt_cache_options: { mode: "implicit", ttl: "30m" },
};

const first = await call({
  ...common,
  messages: [{ role: "user", content: "Compute the 17th prime multiplied by 19, then call echo_value exactly once with the decimal result. Do not answer before calling it." }],
});
assert(first.toolCall.name === "echo_value" && !!first.toolCall.id, "first response did not call echo_value");
assert(
  first.responseItems.some((item) => item.type === "reasoning" && typeof item.encrypted_content === "string"),
  `first response did not expose encrypted reasoning (${JSON.stringify(records[0])})`,
);

const second = await call({
  ...common,
  messages: [
    { role: "user", content: "Compute the 17th prime multiplied by 19, then call echo_value exactly once with the decimal result. Do not answer before calling it." },
    {
      role: "assistant",
      content: null,
      tool_calls: [{
        id: first.toolCall.id,
        type: "function",
        function: { name: first.toolCall.name, arguments: first.toolCall.arguments },
      }],
    },
    { role: "tool", tool_call_id: first.toolCall.id, content: "1121" },
  ],
});
assert(second.content.length > 0, "second response did not finish the tool loop");

const third = await call({
  ...common,
  messages: [
    { role: "user", content: "Compute the 17th prime multiplied by 19, then call echo_value exactly once with the decimal result. Do not answer before calling it." },
    {
      role: "assistant",
      content: null,
      tool_calls: [{
        id: first.toolCall.id,
        type: "function",
        function: { name: first.toolCall.name, arguments: first.toolCall.arguments },
      }],
    },
    { role: "tool", tool_call_id: first.toolCall.id, content: "1121" },
    { role: "assistant", content: second.content },
    { role: "user", content: "Do not call a tool. Reply with NEXT only." },
  ],
});
assert(third.content.trim() === "NEXT", `third response was not exactly NEXT (${JSON.stringify(third.content)}; ${JSON.stringify(records[2]?.eventShapes)})`);

const builtins = await call({
  ...common,
  user: `${user}-builtins`,
  reasoning: { effort: "low", summary: "auto" },
  tool_choice: "none",
  tools: [
    { type: "web_search", search_context_size: "low" },
    {
      type: "tool_search",
      execution: "client",
      description: "Find a named tool",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      type: "namespace",
      name: "mcp__live",
      description: "Live schema check",
      tools: [{ type: "function", name: "noop", description: "No operation", parameters: { type: "object", properties: {} } }],
    },
  ],
  messages: [{ role: "user", content: "Do not call tools. Reply with BUILTINS only." }],
});
assert(builtins.content.includes("BUILTINS"), `built-in tool schema request failed (${JSON.stringify(builtins.content)})`);

const custom = await call({
  ...common,
  user: `${user}-custom`,
  reasoning: { effort: "low", summary: "auto" },
  tools: [{
    type: "custom",
    name: "emit_marker",
    description: "Emit the exact marker",
    format: { type: "grammar", syntax: "lark", definition: 'start: "CUSTOM_OK"' },
  }],
  messages: [{ role: "user", content: "Call emit_marker exactly once with CUSTOM_OK. Do not answer before calling it." }],
});
assert(custom.toolCall.name === "emit_marker" && custom.toolCall.arguments === "CUSTOM_OK", "custom grammar tool did not round-trip");

const mediaPrompt = "Call inspect_media exactly once. After its result, reply with the marker contained in that result only.";
const mediaTools = [{
  type: "function",
  function: {
    name: "inspect_media",
    description: "Inspect a synthetic multimodal result",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    strict: true,
  },
}];
const mediaFirst = await call({
  ...common,
  user: `${user}-media`,
  reasoning: { effort: "low", summary: "auto" },
  tools: mediaTools,
  messages: [{ role: "user", content: mediaPrompt }],
});
assert(mediaFirst.toolCall.name === "inspect_media" && !!mediaFirst.toolCall.id, "multimodal test did not call inspect_media");
const mediaSecond = await call({
  ...common,
  user: `${user}-media`,
  reasoning: { effort: "low", summary: "auto" },
  tools: mediaTools,
  messages: [
    { role: "user", content: mediaPrompt },
    {
      role: "assistant",
      content: null,
      tool_calls: [{
        id: mediaFirst.toolCall.id,
        type: "function",
        function: { name: mediaFirst.toolCall.name, arguments: mediaFirst.toolCall.arguments },
      }],
    },
    {
      role: "tool",
      tool_call_id: mediaFirst.toolCall.id,
      content: [
        { type: "text", text: "MEDIA_OK" },
        {
          type: "image_url",
          image_url: {
            url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            detail: "original",
          },
        },
      ],
    },
  ],
});
assert(mediaSecond.content.trim() === "MEDIA_OK", `multimodal tool output did not round-trip (${JSON.stringify(mediaSecond.content)})`);

assert(records.length === 7, "unexpected upstream call count");
assert(records.every((record) => record.promptCacheOptions && record.streamOptions), "cache or stream options were not preserved");
const cacheControlsAccepted = physical.some((request) => request.promptCacheOptions && request.status >= 200 && request.status < 300);
const implicitCacheFallback = physical.some((request) => request.promptCacheOptions && request.status === 400)
  && physical.some((request) => !request.promptCacheOptions && request.status >= 200 && request.status < 300);
assert(cacheControlsAccepted || implicitCacheFallback, "implicit prompt-cache compatibility failed");
assert(records[0]!.sessionId === records[1]!.sessionId && records[0]!.turnId === records[1]!.turnId, "same-turn metadata changed");
assert(records[1]!.turnId !== records[2]!.turnId, "new user turn reused turn metadata");
if (records[0]!.responseTurnState) assert(records[1]!.turnState, "same-turn follow-up omitted x-codex-turn-state");
else assert(!records[1]!.turnState, "same-turn follow-up invented x-codex-turn-state");
assert(records[1]!.reasoningItems >= records[0]!.responseReasoningItems, "same-turn follow-up omitted encrypted reasoning");
assert(!records[2]!.turnState, "new user turn retained stale x-codex-turn-state");
assert(
  records[2]!.reasoningItems >= records[0]!.responseReasoningItems + records[1]!.responseReasoningItems,
  `new turn omitted prior encrypted reasoning items (${JSON.stringify(records.map((record) => ({ sent: record.reasoningItems, received: record.responseReasoningItems })))})`,
);
assert(records[3]!.toolTypes.join(",") === "web_search,tool_search,namespace", "built-in tool declarations changed");
assert(records[3]!.toolChoice === "none", "explicit tool choice changed");

process.stdout.write(`${JSON.stringify({
  calls: records.length,
  reasoningReplay: records.map((record) => record.reasoningItems),
  turnState: records.map((record) => ({ sent: record.turnState, received: record.responseTurnState })),
  cacheControlsPreserved: records.every((record) => record.promptCacheOptions && record.streamOptions),
  cacheBackendMode: cacheControlsAccepted ? "native" : "implicit-key-fallback",
  turnStateAvailable: records[0]!.responseTurnState,
  encryptedReasoningExposed: first.responseItems.some((item) => item.type === "reasoning" && typeof item.encrypted_content === "string"),
  summaryVisible: first.reasoning.length > 0 || second.reasoning.length > 0,
  detailedUsageVisible: [first.usage, second.usage, third.usage, builtins.usage, custom.usage, mediaFirst.usage, mediaSecond.usage]
    .some((usage) => !!usage?.prompt_tokens_details || !!usage?.completion_tokens_details),
  nextTurnExact: third.content.trim() === "NEXT",
  builtinsSchemaAccepted: builtins.content.includes("BUILTINS"),
  customToolExact: custom.toolCall.name === "emit_marker" && custom.toolCall.arguments === "CUSTOM_OK",
  multimodalToolOutputExact: mediaSecond.content.trim() === "MEDIA_OK",
})}\n`);

async function call(body: JsonObject): Promise<{
  content: string;
  reasoning: string;
  responseItems: JsonObject[];
  toolCall: { id?: string; name?: string; arguments?: string };
  usage: JsonObject | null;
}> {
  const response = await handler(new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer live-test-key", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  const text = await response.text();
  if (!response.ok) {
    const errorBody = asObject(safeJson(text));
    const detail = asObject(errorBody?.error);
    throw new Error(`live proxy request failed: ${typeof detail?.message === "string" ? detail.message : `HTTP ${response.status}`}`);
  }
  const chunks = text.split(/\n\n/).flatMap((block) => {
    const line = block.split(/\r?\n/).find((value) => value.startsWith("data: "));
    if (!line || line === "data: [DONE]") return [];
    return [JSON.parse(line.slice(6)) as JsonObject];
  });
  const streamError = chunks.map((chunk) => asObject(chunk.error)).find((error) => error);
  if (streamError) {
    const detail = typeof streamError.message === "string" ? streamError.message : `HTTP ${response.status}`;
    throw new Error(`live proxy request failed: ${detail}`);
  }
  const deltas = chunks.flatMap((chunk) => Array.isArray(chunk.choices) ? chunk.choices : [])
    .map((choice) => asObject(asObject(choice)?.delta))
    .filter((delta): delta is JsonObject => !!delta);
  const toolCall: { id?: string; name?: string; arguments?: string } = {};
  let content = "";
  let reasoning = "";
  let responseItems: JsonObject[] = [];
  for (const delta of deltas) {
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (Array.isArray(delta.response_items)) {
      responseItems = delta.response_items.map(asObject).filter((item): item is JsonObject => !!item);
    }
    for (const rawTool of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const tool = asObject(rawTool);
      const fn = asObject(tool?.function);
      if (typeof tool?.id === "string") toolCall.id = tool.id;
      if (typeof fn?.name === "string") toolCall.name = fn.name;
      if (typeof fn?.arguments === "string") toolCall.arguments = `${toolCall.arguments ?? ""}${fn.arguments}`;
    }
  }
  return {
    content,
    reasoning,
    responseItems,
    toolCall,
    usage: chunks.map((chunk) => asObject(chunk.usage)).find((usage) => usage) ?? null,
  };
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
