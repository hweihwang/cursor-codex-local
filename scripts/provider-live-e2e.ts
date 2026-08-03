import { Logger } from "../src/log.ts";
import { ProviderConfigStore, type ProviderConfig } from "../src/provider-config.ts";
import { ProviderRegistry } from "../src/provider-registry.ts";
import { createRequestHandler } from "../src/server.ts";
import type { JsonObject, ResponseTelemetry } from "../src/types.ts";

const config = await new ProviderConfigStore().read();
if (!config) throw new Error("provider live E2E requires an existing v1 provider config");

const registry = await ProviderRegistry.create(config);
const telemetry: ResponseTelemetry[] = [];
const proxyKey = `live-${crypto.randomUUID()}`;
const handler = createRequestHandler({
  config: {
    host: "127.0.0.1",
    port: 0,
    tunnel: false,
    defaultModel: config.defaultModel ?? "",
    defaultReasoningEffort: null,
    nativeWebSearch: false,
    verbose: false,
  },
  buildId: "provider-live-e2e",
  proxyKey,
  installationId: crypto.randomUUID(),
  instanceNonce: crypto.randomUUID(),
  registry,
  logger: new Logger(false),
  onResponse: (snapshot) => telemetry.push(snapshot),
});

const results: Array<Record<string, unknown>> = [];
try {
  for (const provider of config.providers) {
    if (provider.type === "codex_subscription") continue;
    const summary = registry.summaries().find((candidate) => candidate.id === provider.id);
    assert(summary?.ready === true, `${provider.name} is configured but not ready: ${summary?.reason ?? "unknown reason"}`);
    if (provider.type === "openai_chat_completions") results.push(await testChatProvider(provider));
    else results.push(await testResponsesProvider(provider));
  }
} finally {
  registry.close();
}

for (const type of ["openai_responses", "openai_chat_completions"] as const) {
  if (!config.providers.some((provider) => provider.type === type)) {
    results.push({ providerType: type, status: "skipped", reason: "not configured" });
  }
}
process.stdout.write(`${JSON.stringify({ providers: results })}\n`);

async function testChatProvider(provider: Extract<ProviderConfig, { type: "openai_chat_completions" }>): Promise<Record<string, unknown>> {
  const model = provider.models[0]!;
  const marker = "CHAT_LIVE_OK";
  const common = { model: model.alias, messages: [{ role: "user", content: `Reply with ${marker} only.` }] };
  const nonStream = await request({ ...common, stream: false });
  const nonStreamContent = await completionContent(nonStream);
  assert(nonStreamContent.includes(marker), `${provider.name} non-stream response omitted ${marker}`);
  const stream = await request({ ...common, stream: true });
  const streamContent = await streamingContent(stream);
  assert(streamContent.includes(marker), `${provider.name} stream response omitted ${marker}`);
  return {
    provider: provider.name,
    providerType: provider.type,
    alias: model.alias,
    status: "passed",
    nonStream: true,
    stream: true,
  };
}

async function testResponsesProvider(provider: Extract<ProviderConfig, { type: "openai_responses" }>): Promise<Record<string, unknown>> {
  const model = provider.models[0]!;
  const identity = `responses-live-${crypto.randomUUID()}`;
  const prompt = "Call echo_live exactly once with any JSON object. After its result, reply with RESPONSES_LIVE_OK only.";
  const tools = [{
    type: "function",
    function: {
      name: "echo_live",
      description: "Return the live E2E marker",
      parameters: { type: "object", properties: {}, additionalProperties: true },
    },
  }];
  const first = await request({
    model: model.alias,
    user: identity,
    reasoning: { effort: "low", summary: "auto" },
    tool_choice: "required",
    tools,
    stream: false,
    messages: [{ role: "user", content: prompt }],
  });
  const firstBody = await completionJson(first);
  const message = completionMessage(firstBody);
  const toolCall = Array.isArray(message.tool_calls) ? message.tool_calls[0] as JsonObject | undefined : undefined;
  const fn = toolCall?.function && typeof toolCall.function === "object" && !Array.isArray(toolCall.function)
    ? toolCall.function as JsonObject
    : null;
  assert(
    typeof toolCall?.id === "string" && toolCall.id.length > 0 && fn?.name === "echo_live" && typeof fn.arguments === "string",
    `${provider.name} did not produce the required echo_live tool call`,
  );
  const second = await request({
    model: model.alias,
    user: identity,
    reasoning: { effort: "low", summary: "auto" },
    tools,
    stream: false,
    messages: [
      { role: "user", content: prompt },
      { role: "assistant", content: null, tool_calls: [toolCall] },
      { role: "tool", tool_call_id: toolCall.id, content: "RESPONSES_LIVE_OK" },
    ],
  });
  const content = await completionContent(second);
  assert(content.includes("RESPONSES_LIVE_OK"), `${provider.name} tool continuation omitted RESPONSES_LIVE_OK`);
  const providerTelemetry = telemetry.filter((snapshot) => snapshot.providerId === provider.id);
  return {
    provider: provider.name,
    providerType: provider.type,
    alias: model.alias,
    status: "passed",
    toolContinuation: true,
    encryptedReasoningReplay: providerTelemetry.some((snapshot) => snapshot.replayedReasoningItems > 0),
  };
}

async function request(body: JsonObject): Promise<Response> {
  const response = await handler(new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${proxyKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  if (response.status === 200) return response;
  const detail = (await response.text()).slice(0, 1_000);
  throw new Error(`provider live request returned HTTP ${response.status}: ${detail}`);
}

function completionContent(response: Response): Promise<string> {
  return completionJson(response).then((completion) => {
    const content = completionMessage(completion).content;
    return typeof content === "string" ? content : "";
  });
}

async function completionJson(response: Response): Promise<JsonObject> {
  const value = await response.json() as unknown;
  assert(!!value && typeof value === "object" && !Array.isArray(value), "provider live response was not a JSON object");
  return value as JsonObject;
}

function completionMessage(completion: JsonObject): JsonObject {
  const choices = Array.isArray(completion.choices) ? completion.choices : [];
  const choice = choices[0];
  const message = choice && typeof choice === "object" && !Array.isArray(choice) ? (choice as JsonObject).message : null;
  assert(!!message && typeof message === "object" && !Array.isArray(message), "provider live response omitted choices[0].message");
  return message as JsonObject;
}

async function streamingContent(response: Response): Promise<string> {
  const text = await response.text();
  let content = "";
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const chunk = JSON.parse(line.slice(6)) as JsonObject;
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const value of choices) {
      const delta = value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject).delta : null;
      if (delta && typeof delta === "object" && !Array.isArray(delta) && typeof (delta as JsonObject).content === "string") {
        content += (delta as JsonObject).content;
      }
    }
  }
  return content;
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
