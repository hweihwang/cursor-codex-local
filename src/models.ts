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

export interface PublishedModelVariant {
  model: PublishedModel;
  publicId: string;
  displayName: string;
  reasoningEffort: ReasoningEffort | null;
}

const VERBOSITIES = new Set(["low", "medium", "high"] as const);
const CURSOR_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const MAX_MODEL_SLUG = "gpt-5.6-sol";
export const MAX_MODEL_PUBLIC_ID = `ccl-${MAX_MODEL_SLUG}-max`;
export const MAX_MODEL_REASONING_EFFORT = "max";

export async function loadModels(path = CODEX_MODELS_CACHE_PATH): Promise<PublishedModel[]> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(
      `Could not read the Codex model cache at ${path}: ${errorMessage(error)}. Open Codex once to refresh the cache, then retry.`,
      { cause: error },
    );
  }
  let root: JsonObject;
  try {
    root = JSON.parse(contents) as JsonObject;
  } catch (error) {
    throw new Error(
      `Could not parse the Codex model cache at ${path}: ${errorMessage(error)}. Open Codex once to refresh the cache, then retry.`,
      { cause: error },
    );
  }
  if (!root || typeof root !== "object" || Array.isArray(root) || !Array.isArray(root.models)) {
    throw new Error(`The Codex model cache at ${path} does not contain a models array. Open Codex once to refresh the cache, then retry.`);
  }
  const seen = new Set<string>();
  const models: PublishedModel[] = [];
  for (const value of root.models) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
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
  if (!models.length) {
    throw new Error(`The Codex model cache at ${path} has no visible model entries. Open Codex once to refresh the cache, then retry.`);
  }
  return models;
}

export function modelsResponse(models: PublishedModel[]): JsonObject {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: "list",
    data: modelVariants(models).map((variant) => ({
      id: variant.publicId,
      object: "model",
      created,
      owned_by: "chatgpt-codex",
      name: variant.displayName,
    })),
  };
}

export function modelVariants(models: readonly PublishedModel[]): PublishedModelVariant[] {
  const model = models.find((candidate) => candidate.slug === MAX_MODEL_SLUG);
  if (!model?.supportedReasoningEfforts.includes(MAX_MODEL_REASONING_EFFORT)) return [];
  return [{
    model,
    publicId: MAX_MODEL_PUBLIC_ID,
    displayName: `${model.displayName} [${effortLabel(MAX_MODEL_REASONING_EFFORT)}]`,
    reasoningEffort: MAX_MODEL_REASONING_EFFORT,
  }];
}

export function resolvePublishedModelVariant(
  value: string,
  models: readonly PublishedModel[],
): PublishedModelVariant | undefined {
  const variant = modelVariants(models)[0];
  if (!variant) return undefined;
  return value === variant.publicId
    || value === variant.model.publicId
    || value === variant.model.slug
    || value === `ccl/${variant.model.slug}`
    ? variant
    : undefined;
}

export function resolveModelVariant(value: string, models: readonly PublishedModel[]): PublishedModelVariant | undefined {
  const published = resolvePublishedModelVariant(value, models);
  if (published) return published;
  const baseIds = new Set(models.map((model) => model.publicId));
  const seen = new Set<string>();
  const variants: PublishedModelVariant[] = [];
  for (const model of models) {
    if (!seen.has(model.publicId)) {
      seen.add(model.publicId);
      variants.push({ model, publicId: model.publicId, displayName: model.displayName, reasoningEffort: null });
    }
    for (const effort of CURSOR_REASONING_EFFORTS) {
      if (!model.supportedReasoningEfforts.includes(effort)) continue;
      const publicId = `${model.publicId}-${effort}`;
      if (baseIds.has(publicId) || seen.has(publicId)) continue;
      seen.add(publicId);
      variants.push({
        model,
        publicId,
        displayName: `${model.displayName} [${effortLabel(effort)}]`,
        reasoningEffort: effort,
      });
    }
  }
  return variants.find((variant) => variant.publicId === value)
    ?? models.map((model) => ({
      model,
      publicId: model.publicId,
      displayName: model.displayName,
      reasoningEffort: null,
    })).find((variant) => variant.model.slug === value);
}

function effortLabel(effort: typeof CURSOR_REASONING_EFFORTS[number]): string {
  if (effort === "xhigh") return "XHigh";
  return `${effort[0]!.toUpperCase()}${effort.slice(1)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
