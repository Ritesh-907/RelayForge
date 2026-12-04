import { describe, expect, it } from "vitest";
import {
  classifyDeliveryResult,
  computeRetryDelayMs,
  parseRetryAfterMs,
  type RetryPolicyConfig
} from "../../src/services/retry-policy.js";

const DEFAULT_POLICY: RetryPolicyConfig = {
  baseDelayMs: 2000,
  multiplier: 2,
  maxDelayMs: 300000,
  jitterMaxMs: 1000,
  maxRetryAfterMs: 300000
};

describe("classifyDeliveryResult", () => {
  it("classifies 2xx as SUCCEEDED and non-retryable", () => {
    expect(
      classifyDeliveryResult({ ok: true, httpStatus: 200, errorCode: null })
    ).toEqual({ outcome: "SUCCEEDED", retryable: false });
    expect(
      classifyDeliveryResult({ ok: true, httpStatus: 204, errorCode: null })
    ).toEqual({ outcome: "SUCCEEDED", retryable: false });
  });

  it("classifies 408, 429, 5xx, and network errors as RETRYABLE_FAILURE", () => {
    for (const status of [408, 429, 500, 502, 503, null]) {
      expect(
        classifyDeliveryResult({
          ok: false,
          httpStatus: status,
          errorCode: status ? `HTTP_${status}` : "ETIMEDOUT"
        })
      ).toEqual({ outcome: "RETRYABLE_FAILURE", retryable: true });
    }
  });

  it("classifies non-408/429 4xx and redirects as NON_RETRYABLE_FAILURE", () => {
    for (const status of [400, 401, 403, 404, 422]) {
      expect(
        classifyDeliveryResult({
          ok: false,
          httpStatus: status,
          errorCode: "HTTP_4XX"
        })
      ).toEqual({ outcome: "NON_RETRYABLE_FAILURE", retryable: false });
    }

    expect(
      classifyDeliveryResult({
        ok: false,
        httpStatus: 302,
        errorCode: "HTTP_REDIRECT_BLOCKED"
      })
    ).toEqual({ outcome: "NON_RETRYABLE_FAILURE", retryable: false });
  });

  it("classifies SSRF_BLOCKED as SECURITY_BLOCKED and non-retryable", () => {
    expect(
      classifyDeliveryResult({
        ok: false,
        httpStatus: null,
        errorCode: "SSRF_BLOCKED"
      })
    ).toEqual({ outcome: "SECURITY_BLOCKED", retryable: false });
  });
});

describe("parseRetryAfterMs & computeRetryDelayMs", () => {
  it("parses integer seconds and HTTP-date Retry-After headers with clamping", () => {
    expect(parseRetryAfterMs("10", 1000, 300000)).toBe(10000);
    expect(parseRetryAfterMs("99999", 1000, 300000)).toBe(300000);
    expect(parseRetryAfterMs("invalid", 1000, 300000)).toBeNull();

    const now = Date.parse("2026-12-04T12:00:00.000Z");
    const target = "Fri, 04 Dec 2026 12:00:15 GMT";
    expect(parseRetryAfterMs(target, now, 300000)).toBe(15000);
  });

  it("computes exponential backoff with bounded jitter and caps at maxDelayMs", () => {
    expect(
      computeRetryDelayMs({
        attemptNumber: 1,
        policy: DEFAULT_POLICY,
        randomFn: () => 0
      })
    ).toBe(2000);

    expect(
      computeRetryDelayMs({
        attemptNumber: 2,
        policy: DEFAULT_POLICY,
        randomFn: () => 0.5
      })
    ).toBe(4500);

    expect(
      computeRetryDelayMs({
        attemptNumber: 10,
        policy: DEFAULT_POLICY,
        randomFn: () => 0.999
      })
    ).toBe(300999);
  });

  it("honors Retry-After when greater than exponential backoff", () => {
    const delay = computeRetryDelayMs({
      attemptNumber: 1,
      policy: DEFAULT_POLICY,
      retryAfterHeader: "30",
      randomFn: () => 0
    });
    expect(delay).toBe(30000);
  });
});
