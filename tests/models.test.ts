import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadModels,
  modelVariants,
  modelsResponse,
  resolvePublishedModelVariant,
} from "../src/models.ts";

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));

describe("model discovery", () => {
  test("publishes visible official cache entries under custom aliases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccl-models-"));
    dirs.push(dir);
    const path = join(dir, "models.json");
    await writeFile(path, JSON.stringify({ models: [
      {
        slug: "gpt-5.6-sol",
        display_name: "GPT-5.6-Sol",
        visibility: "list",
        default_reasoning_level: "ultra",
        supported_reasoning_levels: [{ effort: "high" }, { effort: "max" }, { effort: "ultra" }, { effort: "future_effort" }],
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
      {
        slug: "gpt-other",
        display_name: "GPT Other",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "max" }],
      },
      { slug: "gpt-hidden", visibility: "hide" },
      { slug: "gpt-internal", visibility: "none" },
    ] }));
    const models = await loadModels(path);
    expect(models[0]).toEqual({
      slug: "gpt-5.6-sol",
      publicId: "ccl-gpt-5.6-sol",
      displayName: "GPT-5.6-Sol (Codex Local)",
      defaultReasoningEffort: "ultra",
      supportedReasoningEfforts: ["high", "max", "ultra", "future_effort"],
      useResponsesLite: true,
      supportsParallelToolCalls: false,
      supportsPriority: true,
      supportsWebSearch: true,
      inputModalities: ["text", "image"],
      supportsImageDetailOriginal: true,
      supportsReasoningSummary: false,
      supportVerbosity: true,
      defaultVerbosity: "high",
    });
    expect(models.map((model) => model.slug)).toEqual(["gpt-5.6-sol", "gpt-other"]);
    expect(modelVariants(models).map((variant) => [variant.publicId, variant.reasoningEffort])).toEqual([
      ["ccl-gpt-5.6-sol-max", "max"],
    ]);
    expect((modelsResponse(models).data as any[]).map((model) => model.id)).toEqual([
      "ccl-gpt-5.6-sol-max",
    ]);
    for (const alias of ["ccl-gpt-5.6-sol-max", "ccl-gpt-5.6-sol", "gpt-5.6-sol", "ccl/gpt-5.6-sol"]) {
      expect(resolvePublishedModelVariant(alias, models)?.reasoningEffort).toBe("max");
    }
    expect(resolvePublishedModelVariant("ccl-gpt-other", models)).toBeUndefined();
  });

  test("preserves model-cache read and parse diagnostics", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccl-models-"));
    dirs.push(dir);
    const missing = join(dir, "missing.json");
    await expect(loadModels(missing)).rejects.toThrow(`Could not read the Codex model cache at ${missing}`);

    const malformed = join(dir, "malformed.json");
    await writeFile(malformed, "{not-json");
    await expect(loadModels(malformed)).rejects.toThrow(`Could not parse the Codex model cache at ${malformed}`);
  });

  test("rejects caches without usable model entries instead of publishing a fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ccl-models-"));
    dirs.push(dir);
    const path = join(dir, "models.json");
    await writeFile(path, JSON.stringify({ models: [{ slug: "hidden", visibility: "hide" }] }));
    await expect(loadModels(path)).rejects.toThrow("no visible model entries");
  });
});
