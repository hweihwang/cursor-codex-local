import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModels } from "../src/models.ts";

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));

describe("model discovery", () => {
  test("publishes visible official cache entries under custom aliases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccl-models-"));
    dirs.push(dir);
    const path = join(dir, "models.json");
    await writeFile(path, JSON.stringify({ models: [
      {
        slug: "gpt-current",
        display_name: "GPT Current",
        visibility: "list",
        default_reasoning_level: "ultra",
        supported_reasoning_levels: [{ effort: "high" }, { effort: "future_effort" }],
        use_responses_lite: true,
        supports_parallel_tool_calls: false,
        supports_search_tool: true,
        input_modalities: ["text", "image"],
        supports_image_detail_original: true,
        supports_reasoning_summary_parameter: false,
        service_tiers: [{ id: "priority" }],
        support_verbosity: true,
        default_verbosity: "high",
      },
      { slug: "gpt-hidden", visibility: "hide" },
      { slug: "gpt-internal", visibility: "none" },
    ] }));
    expect(await loadModels(path)).toEqual([{
      slug: "gpt-current",
      publicId: "ccl-gpt-current",
      displayName: "GPT Current (Codex Local)",
      defaultReasoningEffort: "ultra",
      supportedReasoningEfforts: ["ultra", "high", "future_effort"],
      useResponsesLite: true,
      supportsParallelToolCalls: false,
      supportsPriority: true,
      supportsWebSearch: true,
      inputModalities: ["text", "image"],
      supportsImageDetailOriginal: true,
      supportsReasoningSummary: false,
      supportVerbosity: true,
      defaultVerbosity: "high",
    }]);
  });
});
