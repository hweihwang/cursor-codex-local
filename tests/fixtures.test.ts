import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeRequest } from "../src/protocol/request.ts";
import { ChatAccumulator } from "../src/protocol/response.ts";

const fixture = (name: string) => join(import.meta.dir, "fixtures", name);

async function events(name: string): Promise<Record<string, unknown>[]> {
  return (await readFile(fixture(name), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

describe("sanitized wire-shape compatibility fixtures", () => {
  test("normalizes a Cursor Responses-shaped request without flattening its conversation", async () => {
    const raw = JSON.parse(await readFile(fixture("cursor-responses-request.json"), "utf8"));
    const result = normalizeRequest(raw, {
      installationId: "11111111-1111-4111-8111-111111111111",
      defaultModel: "ccl-gpt-5.5",
      defaultReasoningEffort: "high",
      models: [{
        slug: "gpt-5.6-sol",
        publicId: "ccl-gpt-5.6-sol",
        displayName: "GPT-5.6 Sol",
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        useResponsesLite: true,
        supportsParallelToolCalls: true,
        supportsPriority: true,
        supportsWebSearch: true,
        inputModalities: ["text", "image"],
        supportsImageDetailOriginal: true,
        supportsReasoningSummary: true,
        supportVerbosity: true,
        defaultVerbosity: "low",
      }],
    });
    expect(result.upstream.instructions).toBeUndefined();
    expect(result.useResponsesLite).toBeTrue();
    expect(result.sendResponsesLiteHeader).toBeFalse();
    expect(result.upstream.input).toHaveLength(3);
    expect((result.upstream.input as any[])[0].tools).toHaveLength(2);
    expect(result.upstream.tools).toEqual([{ type: "web_search", external_web_access: true }]);
    expect(result.upstream.store).toBe(false);
    expect(result.upstream.stream_options).toEqual({ reasoning_summary_delivery: "sequential_cutoff" });
    expect(result.upstream.prompt_cache_options).toEqual({ mode: "implicit", ttl: "30m" });
    expect(result.upstream.client_metadata).toEqual({ session_id: "fixture-conversation", thread_id: "fixture-thread" });
  });

  test("recovers ApplyPatch when the added event is absent", async () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    const chunks = (await events("apply-patch-missing-added.jsonl")).flatMap((event) => mapper.consume(event));
    mapper.assertTerminal();
    const completion = mapper.toCompletion() as any;
    expect(completion.choices[0].message.tool_calls[0]).toEqual({
      id: "call_patch",
      type: "function",
      function: { name: "ApplyPatch", arguments: "*** Begin Patch" },
    });
    expect(chunks.some((chunk: any) => chunk.choices?.[0]?.finish_reason === "tool_calls")).toBe(true);
  });

  test("keeps interleaved function and custom calls isolated", async () => {
    const mapper = new ChatAccumulator({ publicModel: "ccl-gpt-5.5" });
    for (const event of await events("parallel-interleaved.jsonl")) mapper.consume(event);
    const calls = (mapper.toCompletion() as any).choices[0].message.tool_calls;
    expect(calls[0].function.arguments).toBe('{"path":"a"}');
    expect(calls[1].function.arguments).toBe("*** Begin");
  });
});
