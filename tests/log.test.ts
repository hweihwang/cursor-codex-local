import { describe, expect, test } from "bun:test";
import { Logger } from "../src/log.ts";

class CapturingLogger extends Logger {
  readonly messages: string[] = [];

  override verbose(message: string): void {
    this.messages.push(message);
  }
}

describe("safe structural logging", () => {
  test("reports Responses Lite tools and cache controls without values", () => {
    const logger = new CapturingLogger(true);
    logger.requestShape({
      model: "gpt-5.6-sol",
      input: [
        { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "secret_tool" }] },
        { type: "reasoning", encrypted_content: "secret-reasoning" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "secret-prompt" }] },
      ],
      reasoning: { effort: "max", summary: "auto", context: "all_turns" },
      prompt_cache_key: "secret-cache-key",
      include: ["reasoning.encrypted_content"],
      tool_choice: "auto",
      parallel_tool_calls: false,
      client_metadata: { session_id: "secret-session", thread_id: "secret-thread", turn_id: "secret-turn" },
    });
    expect(logger.messages[0]).toContain("effort=max");
    expect(logger.messages[0]).toContain("lite=true");
    expect(logger.messages[0]).toContain("tools=[function=1]");
    expect(logger.messages[0]).toContain("cache=key-only cache_key=true");
    expect(logger.messages[0]).not.toContain("secret");
  });

  test("reports transport, cache usage, and reasoning usage structurally", () => {
    const logger = new CapturingLogger(true);
    logger.upstreamShape({
      transport: "websocket",
      cacheMode: "key-only",
      cacheFallback: true,
      responsesLiteHeader: true,
      turnStateReused: false,
      previousResponseReused: true,
      websocketContinuation: "reused",
      httpFallbackReason: null,
    });
    logger.responseShape([
      { type: "reasoning", encrypted_content: "secret", summary: [{ type: "summary_text", text: "secret" }] },
      { type: "function_call", name: "secret_tool", arguments: "secret" },
    ], {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 },
      completion_tokens_details: { reasoning_tokens: 12 },
    }, 1234.4);
    expect(logger.messages[0]).toBe(
      "upstream transport=websocket responses_lite_header=true cache=key-only cache_fallback=true"
      + " turn_state_reused=false previous_response_reused=true websocket_continuation=reused http_fallback=-",
    );
    expect(logger.messages[1]).toContain("elapsed_ms=1234");
    expect(logger.messages[1]).toContain("output=[function_call=1,reasoning=1]");
    expect(logger.messages[1]).toContain("usage_cached=80 usage_cache_write=10");
    expect(logger.messages[1]).toContain("usage_reasoning=12");
    expect(logger.messages[1]).not.toContain("secret");
  });
});
