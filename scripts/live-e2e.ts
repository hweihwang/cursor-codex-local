import { CodexAuth } from "../src/auth/codex-auth.ts";
import { ConversationStateStore } from "../src/conversation-state.ts";
import { Logger } from "../src/log.ts";
import { loadModels } from "../src/models.ts";
import type { WebSocketLike } from "../src/responses-websocket.ts";
import { createRequestHandler } from "../src/server.ts";
import type { JsonObject } from "../src/types.ts";
import { CodexUpstream, type UpstreamRequest, type UpstreamTransport } from "../src/upstream.ts";

interface RecordShape {
  transport: "http" | "websocket";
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
  reasoningSummary: string | null;
  responsesLiteHeader: boolean;
  liveWebSearch: boolean;
}

const records: RecordShape[] = [];
const physical: Array<{ promptCacheKey: string | null; promptCacheOptions: boolean; status: number }> = [];
const websocketSends: Array<{ previousResponseId: boolean; inputCount: number }> = [];
const auth = new CodexAuth();
const recordingFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const body = typeof init?.body === "string" ? asObject(safeJson(init.body)) : null;
  const response = await fetch(input, init);
  physical.push({
    promptCacheKey: typeof body?.prompt_cache_key === "string" ? body.prompt_cache_key : null,
    promptCacheOptions: !!body?.prompt_cache_options,
    status: response.status,
  });
  return response;
};
const actual = new CodexUpstream(auth, {
  fetchFn: recordingFetch,
  webSocketFactory: (url, options) => {
    const Constructor = WebSocket as unknown as new (target: string, init: Bun.WebSocketOptions) => WebSocket;
    const socket = new Constructor(url, options);
    const wrapped: WebSocketLike = {
      get readyState() { return socket.readyState; },
      send(data) {
        const body = asObject(safeJson(data));
        websocketSends.push({
          previousResponseId: typeof body?.previous_response_id === "string",
          inputCount: Array.isArray(body?.input) ? body.input.length : -1,
        });
        socket.send(data);
      },
      close(code, reason) { socket.close(code, reason); },
      terminate() {
        const terminate = (socket as WebSocket & { terminate?: () => void }).terminate;
        if (terminate) terminate.call(socket);
        else socket.close();
      },
      addEventListener(type, listener) { socket.addEventListener(type, listener); },
      removeEventListener(type, listener) { socket.removeEventListener(type, listener); },
    };
    return wrapped;
  },
});
const httpOnly = new CodexUpstream(auth, { fetchFn: recordingFetch, webSocketFactory: null });
const recording: UpstreamTransport = {
  async start(request: UpstreamRequest): Promise<Response> {
    const input = Array.isArray(request.body.input) ? request.body.input as JsonObject[] : [];
    const liteTools = input.flatMap((item) => item.type === "additional_tools" && Array.isArray(item.tools) ? item.tools as JsonObject[] : []);
    const hostedTools = Array.isArray(request.body.tools) ? request.body.tools as JsonObject[] : [];
    const tools = [...hostedTools, ...liteTools];
    const metadata = asObject(request.body.client_metadata);
    const reasoning = asObject(request.body.reasoning);
    const record: RecordShape = {
      transport: "http",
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
      reasoningSummary: typeof reasoning?.summary === "string" ? reasoning.summary : null,
      responsesLiteHeader: request.useResponsesLite === true,
      liveWebSearch: hostedTools.some((tool) => tool.type === "web_search" && tool.external_web_access === true),
    };
    records.push(record);
    const response = typeof request.body.prompt_cache_key === "string" && request.body.prompt_cache_key.endsWith("-http-cache-probe")
      ? await httpOnly.start(request)
      : await actual.start(request);
    record.transport = response.headers.get("x-codex-upstream-transport") === "websocket" ? "websocket" : "http";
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
const legacyModel = models.find((item) => item.slug === "gpt-5.5");
if (!legacyModel) throw new Error("gpt-5.5 is unavailable");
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
  instanceNonce: "live-e2e-instance",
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

const legacy = await call({
  model: legacyModel.publicId,
  prompt_cache_key: `${user}-legacy-cache`,
  reasoning: { effort: "low", summary: "auto" },
  prompt_cache_options: { mode: "implicit", ttl: "30m" },
  stream: true,
  messages: [{ role: "user", content: "Reply with LEGACY_OK only." }],
});
assert(legacy.content.trim() === "LEGACY_OK", `legacy cache request was not exactly LEGACY_OK (${JSON.stringify(legacy.content)})`);

const httpCacheProbeKey = `${user}-http-cache-probe`;
const httpCacheProbe = await call({
  model: model.publicId,
  prompt_cache_key: httpCacheProbeKey,
  user: httpCacheProbeKey,
  reasoning: { effort: "low", summary: "auto" },
  stream: true,
  stream_options: { include_usage: true },
  prompt_cache_options: { mode: "implicit", ttl: "30m" },
  messages: [{ role: "user", content: "Reply with CACHE_OK only." }],
});
assert(httpCacheProbe.content.trim() === "CACHE_OK", `HTTP cache response was not exactly CACHE_OK (${JSON.stringify(httpCacheProbe.content)})`);

const nativeSearch = await call({
  model: model.publicId,
  prompt_cache_key: `${user}-native-search`,
  user: `${user}-native-search`,
  client_metadata: { native_search: true, probe_number: 1 },
  reasoning: { effort: "low" },
  tool_choice: "required",
  stream: true,
  messages: [{
    role: "user",
    content: "Use native web search before answering. Search the official OpenAI homepage. Include SEARCH_OK in a concise answer and cite the official OpenAI homepage.",
  }],
});
assert(nativeSearch.content.includes("SEARCH_OK"), `native web-search response omitted SEARCH_OK (${JSON.stringify(nativeSearch.content)})`);
assert(nativeSearch.responseItems.some((item) => item.type === "web_search_call"), "native web search did not produce a web_search_call");
assert(
  nativeSearch.annotations.some((annotation) => {
    const citation = asObject(annotation.url_citation);
    return annotation.type === "url_citation" && typeof citation?.url === "string" && citation.url.startsWith("https://");
  }),
  `native web search did not expose a Chat URL citation (${JSON.stringify(nativeSearch.annotations)})`,
);

const websocketSendStart = websocketSends.length;
const websocketCacheKey = `${user}-websocket`;
const websocketProbe = await call({
  model: model.publicId,
  prompt_cache_key: websocketCacheKey,
  user: `${user}-websocket`,
  reasoning: { effort: "low", summary: "auto" },
  stream: true,
  messages: [{ role: "user", content: "Reply with WS_OK only." }],
});
assert(websocketProbe.content.trim() === "WS_OK", `websocket response was not exactly WS_OK (${JSON.stringify(websocketProbe.content)})`);

const websocketNext = await call({
  model: model.publicId,
  prompt_cache_key: websocketCacheKey,
  user: `${user}-websocket`,
  reasoning: { effort: "low", summary: "auto" },
  stream: true,
  messages: [
    { role: "user", content: "Reply with WS_OK only." },
    {
      role: "assistant",
      content: websocketProbe.content,
      ...(websocketProbe.reasoning ? { reasoning_content: websocketProbe.reasoning } : {}),
    },
    { role: "user", content: "Reply with WS_NEXT only." },
  ],
});
assert(websocketNext.content.trim() === "WS_NEXT", `websocket continuation was not exactly WS_NEXT (${JSON.stringify(websocketNext.content)})`);
const websocketProbeSends = websocketSends.slice(websocketSendStart);

assert(records.length === 12, "unexpected upstream call count");
assert(records.slice(0, 7).every((record) => record.promptCacheOptions && record.streamOptions), "cache or stream options were not preserved");
assert(records.slice(0, 7).every((record) => record.transport === "websocket"), `implicit cache options blocked WebSocket transport (${JSON.stringify(records.slice(0, 7))})`);
assert(!records[7]!.promptCacheOptions, "unsupported legacy implicit cache options reached upstream");
assert(records[8]!.promptCacheOptions && records[8]!.transport === "http", "dedicated HTTP cache probe did not preserve modern cache options");
assert(records.slice(9).every((record) => record.transport === "websocket"), `websocket transport fell back to HTTP (${JSON.stringify(records.slice(9))})`);
assert(records[9]!.toolTypes[0] === "web_search", "native web search was not injected");
assert(records[9]!.liveWebSearch, "native web search was not configured for live OpenAI access");
assert(!records[9]!.responsesLiteHeader, "Responses Lite header blocked hosted native web search");
assert(records[9]!.reasoningSummary === "concise", "omitted reasoning summary did not default to concise");
assert(websocketProbeSends.length === 2, `unexpected websocket send count (${JSON.stringify(websocketProbeSends)})`);
assert(!websocketProbeSends[0]!.previousResponseId, "first websocket request unexpectedly continued another response");
assert(
  websocketProbeSends[1]!.previousResponseId && websocketProbeSends[1]!.inputCount === 1,
  `websocket continuation did not send one incremental item (${JSON.stringify(websocketProbeSends)})`,
);
const cacheProbeRequests = physical.filter((request) => request.promptCacheKey === httpCacheProbeKey);
const cacheControlsAccepted = cacheProbeRequests.some((request) => request.promptCacheOptions && request.status >= 200 && request.status < 300);
const implicitCacheFallback = cacheProbeRequests.some((request) => request.promptCacheOptions && request.status === 400)
  && cacheProbeRequests.some((request) => !request.promptCacheOptions && request.status >= 200 && request.status < 300);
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
  transports: records.map((record) => record.transport),
  reasoningReplay: records.map((record) => record.reasoningItems),
  turnState: records.map((record) => ({ sent: record.turnState, received: record.responseTurnState })),
  cacheControlsPreserved: records.slice(0, 7).every((record) => record.promptCacheOptions && record.streamOptions),
  cacheBackendMode: cacheControlsAccepted ? "native" : "implicit-key-fallback",
  legacyImplicitCacheNormalized: !records[7]!.promptCacheOptions,
  turnStateAvailable: records[0]!.responseTurnState,
  encryptedReasoningExposed: first.responseItems.some((item) => item.type === "reasoning" && typeof item.encrypted_content === "string"),
  summaryVisible: first.reasoning.length > 0 || second.reasoning.length > 0,
  detailedUsageVisible: [first.usage, second.usage, third.usage, builtins.usage, custom.usage, mediaFirst.usage, mediaSecond.usage]
    .some((usage) => !!usage?.prompt_tokens_details || !!usage?.completion_tokens_details),
  nextTurnExact: third.content.trim() === "NEXT",
  builtinsSchemaAccepted: builtins.content.includes("BUILTINS"),
  customToolExact: custom.toolCall.name === "emit_marker" && custom.toolCall.arguments === "CUSTOM_OK",
  multimodalToolOutputExact: mediaSecond.content.trim() === "MEDIA_OK",
  nativeWebSearch: nativeSearch.responseItems.some((item) => item.type === "web_search_call"),
  nativeWebSearchCitation: nativeSearch.annotations.some((annotation) => annotation.type === "url_citation"),
  nativeWebSearchLive: records[9]!.liveWebSearch,
  cursorCacheOptionsWebsocket: records.slice(0, 7).every((record) => record.transport === "websocket"),
  websocketTransport: records.slice(10).every((record) => record.transport === "websocket"),
  websocketContinuation: websocketProbeSends[1]?.previousResponseId === true && websocketProbeSends[1]?.inputCount === 1,
})}\n`);
actual.close();
httpOnly.close();

async function call(body: JsonObject): Promise<{
  content: string;
  reasoning: string;
  responseItems: JsonObject[];
  annotations: JsonObject[];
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
  const annotations: JsonObject[] = [];
  for (const delta of deltas) {
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (Array.isArray(delta.response_items)) {
      responseItems = delta.response_items.map(asObject).filter((item): item is JsonObject => !!item);
    }
    if (Array.isArray(delta.annotations)) {
      annotations.push(...delta.annotations.map(asObject).filter((annotation): annotation is JsonObject => !!annotation));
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
    annotations,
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
