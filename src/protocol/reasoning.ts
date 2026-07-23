import type { JsonObject } from "../types.ts";

const MAX_SIGNATURE_BYTES = 32 * 1024 * 1024;

export interface SanitizeReasoningOptions {
  trustedEncryptedContent?: boolean;
}

export function isValidEncryptedReasoning(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const signature = value.trim();
  if (signature !== value || !signature || signature.length > MAX_SIGNATURE_BYTES || !signature.startsWith("gAAAA")) return false;
  if (!/^[a-zA-Z0-9_=-]+$/.test(signature)) return false;
  try {
    const normalized = signature.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const decoded = Buffer.from(padded, "base64");
    if (decoded.length < 73 || decoded[0] !== 0x80) return false;
    const ciphertextLength = decoded.length - 1 - 8 - 16 - 32;
    return ciphertextLength > 0 && ciphertextLength % 16 === 0;
  } catch {
    return false;
  }
}

export function sanitizeReasoningItem(
  item: Record<string, unknown>,
  options: SanitizeReasoningOptions = {},
): Record<string, unknown> | null {
  const clone = { ...item };
  const trustedOpaque = options.trustedEncryptedContent
    && typeof clone.encrypted_content === "string"
    && clone.encrypted_content.length > 0
    && Buffer.byteLength(clone.encrypted_content) <= MAX_SIGNATURE_BYTES;
  if (!trustedOpaque && !isValidEncryptedReasoning(clone.encrypted_content)) {
    delete clone.encrypted_content;
    delete clone.id;
  }
  const summary = Array.isArray(clone.summary) ? clone.summary : [];
  if (!("encrypted_content" in clone) && summary.length === 0) return null;
  return clone;
}

export function stripInvalidReasoning(body: JsonObject): JsonObject | null {
  if (!Array.isArray(body.input)) return null;
  let changed = false;
  const input: unknown[] = [];
  for (const value of body.input) {
    const item = value as JsonObject;
    if (item?.type === "reasoning") changed = true;
    else input.push(value);
  }
  return changed ? { ...body, input } : null;
}

export function isInvalidReasoningFailure(value: unknown): boolean {
  let detail = "";
  if (typeof value === "string") detail = value;
  else if (value instanceof Error) {
    const code = (value as Error & { code?: unknown }).code;
    detail = `${typeof code === "string" ? code : ""} ${value.message}`;
  } else if (value && typeof value === "object") {
    const failure = value as Record<string, unknown>;
    detail = `${typeof failure.code === "string" ? failure.code : ""} ${typeof failure.message === "string" ? failure.message : ""}`;
  }
  const lower = detail.toLowerCase();
  return lower.includes("thinking_signature_invalid")
    || lower.includes("invalid reasoning")
    || lower.includes("encrypted_content")
    || (lower.includes("item with id") && lower.includes("not found"))
    || lower.includes("items are not persisted when store is set to false");
}
