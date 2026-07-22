const MAX_SIGNATURE_BYTES = 32 * 1024 * 1024;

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

export function sanitizeReasoningItem(item: Record<string, unknown>): Record<string, unknown> | null {
  const clone = { ...item };
  if (!isValidEncryptedReasoning(clone.encrypted_content)) {
    delete clone.encrypted_content;
    delete clone.id;
  }
  const summary = Array.isArray(clone.summary) ? clone.summary : [];
  if (!("encrypted_content" in clone) && summary.length === 0) return null;
  return clone;
}
