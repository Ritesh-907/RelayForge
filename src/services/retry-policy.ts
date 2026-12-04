import type { AttemptOutcome } from "@prisma/client";
import type { SendWebhookResult } from "./webhook-sender.js";

export interface RetryPolicyConfig {
  baseDelayMs: number;
  multiplier: number;
  maxDelayMs: number;
  jitterMaxMs: number;
  maxRetryAfterMs: number;
}

export interface FailureClassification {
  outcome: AttemptOutcome;
  retryable: boolean;
}

/**
 * Classifies an outbound delivery result into a durable AttemptOutcome and
 * whether the delivery is eligible for another retry attempt.
 */
export function classifyDeliveryResult(
  result: Pick<SendWebhookResult, "ok" | "httpStatus" | "errorCode">
): FailureClassification {
  if (result.ok) {
    return { outcome: "SUCCEEDED", retryable: false };
  }

  if (result.errorCode === "SSRF_BLOCKED") {
    return { outcome: "SECURITY_BLOCKED", retryable: false };
  }

  if (result.errorCode === "HTTP_REDIRECT_BLOCKED") {
    return { outcome: "NON_RETRYABLE_FAILURE", retryable: false };
  }

  if (result.httpStatus === null) {
    // Network error, DNS resolution failure, connection reset, or timeout
    return { outcome: "RETRYABLE_FAILURE", retryable: true };
  }

  if (
    result.httpStatus === 408 ||
    result.httpStatus === 429 ||
    result.httpStatus >= 500
  ) {
    return { outcome: "RETRYABLE_FAILURE", retryable: true };
  }

  return { outcome: "NON_RETRYABLE_FAILURE", retryable: false };
}

/**
 * Parses an HTTP `Retry-After` header (integer seconds or HTTP-date) into
 * milliseconds, clamped to `[0, maxRetryAfterMs]`. Returns `null` if invalid.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
  maxRetryAfterMs = 300000
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(Math.max(0, seconds * 1000), maxRetryAfterMs);
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) {
    return null;
  }

  const deltaMs = Math.max(0, targetMs - nowMs);
  return Math.min(deltaMs, maxRetryAfterMs);
}

/**
 * Computes the next retry delay in milliseconds using 1-based attemptNumber:
 * `min(baseDelayMs * multiplier^(attemptNumber - 1), maxDelayMs) + random(0, jitterMaxMs)`.
 * When `Retry-After` is present (e.g. HTTP 429), takes the max of backoff and
 * clamped Retry-After.
 */
export function computeRetryDelayMs(params: {
  attemptNumber: number;
  policy: RetryPolicyConfig;
  retryAfterHeader?: string | null;
  randomFn?: () => number;
  nowMs?: number;
}): number {
  const {
    attemptNumber,
    policy,
    retryAfterHeader,
    randomFn = Math.random,
    nowMs = Date.now()
  } = params;

  const exponent = Math.max(0, attemptNumber - 1);
  const exponentialDelay = Math.min(
    policy.baseDelayMs * Math.pow(policy.multiplier, exponent),
    policy.maxDelayMs
  );

  const jitter =
    policy.jitterMaxMs > 0
      ? Math.floor(Math.min(0.999999999, Math.max(0, randomFn())) * policy.jitterMaxMs)
      : 0;

  const jitteredDelay = Math.round(exponentialDelay + jitter);
  const retryAfterMs = parseRetryAfterMs(
    retryAfterHeader,
    nowMs,
    policy.maxRetryAfterMs
  );

  if (retryAfterMs !== null) {
    return Math.max(jitteredDelay, retryAfterMs);
  }

  return jitteredDelay;
}
