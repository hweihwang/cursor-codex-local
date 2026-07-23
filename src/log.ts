import type { JsonObject, Usage } from "./types.ts";

export class Logger {
  constructor(private readonly verboseEnabled = false) {}

  info(message: string): void {
    process.stderr.write(`[cursor-codex-local] ${message}\n`);
  }

  warn(message: string): void {
    process.stderr.write(`[cursor-codex-local] warning: ${message}\n`);
  }

  error(message: string): void {
    process.stderr.write(`[cursor-codex-local] error: ${message}\n`);
  }

  verbose(message: string): void {
    if (this.verboseEnabled) process.stderr.write(`[cursor-codex-local] debug: ${message}\n`);
  }

  requestShape(body: JsonObject): void {
    if (!this.verboseEnabled) return;
    const input = objectArray(body.input);
    const directTools = objectArray(body.tools);
    const liteTools = input.flatMap((item) => item.type === "additional_tools" ? objectArray(item.tools) : []);
    const tools = [...directTools, ...liteTools];
    const reasoning = asObject(body.reasoning);
    const metadata = asObject(body.client_metadata);
    const metadataKinds = [
      hasString(metadata?.session_id) ? "session" : null,
      hasString(metadata?.thread_id) ? "thread" : null,
      hasString(metadata?.turn_id) ? "turn" : null,
      hasString(metadata?.["x-codex-window-id"]) ? "window" : null,
      hasString(metadata?.["x-codex-turn-metadata"]) ? "turn-metadata" : null,
    ].filter((value): value is string => value !== null);
    const include = Array.isArray(body.include) ? body.include : [];
    this.verbose([
      `request model=${safeLabel(body.model)}`,
      `effort=${safeLabel(reasoning?.effort)}`,
      `summary=${safeLabel(reasoning?.summary)}`,
      `context=${safeLabel(reasoning?.context)}`,
      `lite=${liteTools.length > 0 || input.some((item) => item.type === "additional_tools")}`,
      `input=[${counts(input.map((item) => itemLabel(item)))}]`,
      `tools=[${counts(tools.map((tool) => safeLabel(tool.type)))}]`,
      `tool_choice=${toolChoiceLabel(body.tool_choice)}`,
      `parallel=${typeof body.parallel_tool_calls === "boolean" ? body.parallel_tool_calls : "-"}`,
      `cache=${cacheMode(body)}`,
      `cache_key=${hasString(body.prompt_cache_key)}`,
      `encrypted_reasoning=${include.includes("reasoning.encrypted_content")}`,
      `metadata=[${metadataKinds.join(",")}]`,
    ].join(" "));
  }

  upstreamShape(diagnostics: {
    transport: "http" | "websocket";
    cacheMode: string;
    cacheFallback: boolean;
    responsesLiteHeader: boolean;
    turnStateReused: boolean;
    previousResponseReused: boolean;
    websocketContinuation: string | null;
    httpFallbackReason: string | null;
  }): void {
    if (!this.verboseEnabled) return;
    this.verbose(
      `upstream transport=${diagnostics.transport} responses_lite_header=${diagnostics.responsesLiteHeader} cache=${safeLabel(diagnostics.cacheMode)}`
      + ` cache_fallback=${diagnostics.cacheFallback} turn_state_reused=${diagnostics.turnStateReused}`
      + ` previous_response_reused=${diagnostics.previousResponseReused}`
      + ` websocket_continuation=${safeLabel(diagnostics.websocketContinuation)} http_fallback=${safeLabel(diagnostics.httpFallbackReason)}`,
    );
  }

  responseShape(items: readonly JsonObject[], usage: Usage | null, elapsedMs: number): void {
    if (!this.verboseEnabled) return;
    const reasoning = items.filter((item) => item.type === "reasoning");
    const encrypted = reasoning.filter((item) => hasString(item.encrypted_content)).length;
    const summaries = reasoning.filter((item) => Array.isArray(item.summary) && item.summary.length > 0).length;
    const inputDetails = usage?.prompt_tokens_details;
    const outputDetails = usage?.completion_tokens_details;
    this.verbose([
      `response elapsed_ms=${Math.max(0, Math.round(elapsedMs))}`,
      `output=[${counts(items.map((item) => safeLabel(item.type)))}]`,
      `reasoning_encrypted=${encrypted}`,
      `reasoning_summary=${summaries}`,
      `usage_input=${numberLabel(usage?.prompt_tokens)}`,
      `usage_cached=${numberLabel(inputDetails?.cached_tokens)}`,
      `usage_cache_write=${numberLabel(inputDetails?.cache_write_tokens)}`,
      `usage_output=${numberLabel(usage?.completion_tokens)}`,
      `usage_reasoning=${numberLabel(outputDetails?.reasoning_tokens)}`,
    ].join(" "));
  }
}

function objectArray(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.map(asObject).filter((item): item is JsonObject => item !== null) : [];
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function itemLabel(item: JsonObject): string {
  const type = safeLabel(item.type, "message");
  const role = safeLabel(item.role);
  return role === "-" ? type : `${type}:${role}`;
}

function toolChoiceLabel(value: unknown): string {
  if (typeof value === "string") return safeLabel(value);
  return asObject(value) ? "forced" : "-";
}

function cacheMode(body: JsonObject): string {
  const options = asObject(body.prompt_cache_options);
  if (options) return options.mode === "explicit" ? "explicit" : "implicit";
  if (body.prompt_cache_retention === "24h") return "retention-24h";
  if (body.prompt_cache_retention === "in_memory") return "retention-memory";
  return hasString(body.prompt_cache_key) ? "key-only" : "off";
}

function counts(values: string[]): string {
  const result = new Map<string, number>();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return [...result].sort(([left], [right]) => left.localeCompare(right)).map(([value, count]) => `${value}=${count}`).join(",");
}

function safeLabel(value: unknown, fallback = "-"): string {
  return typeof value === "string" && /^[a-zA-Z0-9._/-]{1,96}$/.test(value) ? value : fallback;
}

function hasString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function numberLabel(value: unknown): string | number {
  return typeof value === "number" && Number.isFinite(value) ? value : "-";
}
