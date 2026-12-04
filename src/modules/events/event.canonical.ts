import crypto from "node:crypto";

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic SHA-256 hex digest over canonical (key-sorted) JSON
 * so idempotency checks treat semantically identical objects consistently.
 */
export function computePayloadSha256(payload: Record<string, unknown>): string {
  const canonical = JSON.stringify(sortJsonValue(payload));
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Serializes the outbound webhook payload once at ingestion time so every
 * delivery attempt and manual replay signs the exact same UTF-8 bytes.
 */
export function serializeEventPayload(payload: Record<string, unknown>): string {
  return JSON.stringify(payload);
}
