import { readFile } from "node:fs/promises";
import { CODEX_MODELS_CACHE_PATH } from "./constants.ts";
import { isReasoningEffort, type JsonObject, type ReasoningEffort } from "./types.ts";

export interface PublishedModel {
  slug: string;
  publicId: string;
  displayName: string;
  defaultReasoningEffort: ReasoningEffort;
  supportedReasoningEfforts: ReasoningEffort[];
  useResponsesLite: boolean;
  supportsParallelToolCalls: boolean;
  supportsPriority: boolean;
  supportsWebSearch: boolean;
  inputModalities: Array<"text" | "image" | "audio">;
  supportsImageDetailOriginal: boolean;
  supportsReasoningSummary: boolean;
  supportVerbosity: boolean;
  defaultVerbosity: "low" | "medium" | "high" | null;
}

const FALLBACK: PublishedModel[] = [{
  slug: "gpt-5.5",
  publicId: "ccl-gpt-5.5",
  displayName: "GPT-5.5 (Codex Local)",
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
  useResponsesLite: false,
  supportsParallelToolCalls: true,
  supportsPriority: true,
  supportsWebSearch: true,
  inputModalities: ["text", "image"],
  supportsImageDetailOriginal: true,
  supportsReasoningSummary: true,
  supportVerbosity: true,
  defaultVerbosity: "low",
}];
const VERBOSITIES = new Set(["low", "medium", "high"] as const);

export async function loadModels(path = CODEX_MODELS_CACHE_PATH): Promise<PublishedModel[]> {
  try {
    const root = JSON.parse(await readFile(path, "utf8")) as JsonObject;
    if (!Array.isArray(root.models)) return FALLBACK;
    const seen = new Set<string>();
    const models: PublishedModel[] = [];
    for (const value of root.models) {
      const model = value as JsonObject;
      const slug = typeof model.slug === "string" ? model.slug.trim() : "";
      if (!slug || seen.has(slug) || model.visibility === "hide" || model.visibility === "none") continue;
      seen.add(slug);
      const rawEffort = model.default_reasoning_level;
      const effort = isReasoningEffort(rawEffort) ? rawEffort : "medium";
      const discoveredReasoningEfforts = Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels.flatMap((value) => {
          const level = value as JsonObject;
          return isReasoningEffort(level.effort) ? [level.effort] : [];
        })
        : [];
      const supportedReasoningEfforts = [...new Set(discoveredReasoningEfforts)];
      if (!supportedReasoningEfforts.includes(effort)) supportedReasoningEfforts.unshift(effort);
      const rawVerbosity = model.default_verbosity;
      const defaultVerbosity = typeof rawVerbosity === "string" && VERBOSITIES.has(rawVerbosity as "low" | "medium" | "high")
        ? rawVerbosity as "low" | "medium" | "high" : null;
      const inputModalities = Array.isArray(model.input_modalities)
        ? model.input_modalities.filter((value): value is "text" | "image" | "audio" => value === "text" || value === "image" || value === "audio")
        : ["text" as const, "image" as const];
      const serviceTiers = Array.isArray(model.service_tiers) ? model.service_tiers : [];
      models.push({
        slug,
        publicId: `ccl-${slug}`,
        displayName: `${typeof model.display_name === "string" ? model.display_name : slug} (Codex Local)`,
        defaultReasoningEffort: effort,
        supportedReasoningEfforts,
        useResponsesLite: model.use_responses_lite === true,
        supportsParallelToolCalls: model.supports_parallel_tool_calls !== false,
        supportsPriority: serviceTiers.some((value) => (value as JsonObject)?.id === "priority"),
        supportsWebSearch: model.supports_search_tool === true,
        inputModalities: inputModalities.length ? inputModalities : ["text"],
        supportsImageDetailOriginal: model.supports_image_detail_original === true,
        supportsReasoningSummary: model.supports_reasoning_summary_parameter !== false,
        supportVerbosity: model.support_verbosity === true,
        defaultVerbosity,
      });
    }
    return models.length ? models : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

export function modelsResponse(models: PublishedModel[]): JsonObject {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: "list",
    data: models.map((model) => ({
      id: model.publicId,
      object: "model",
      created,
      owned_by: "chatgpt-codex",
      name: model.displayName,
    })),
  };
}
