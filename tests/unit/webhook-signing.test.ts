import { describe, expect, it } from "vitest";
import {
  signWebhookPayload,
  verifyRelayForgeSignature
} from "../../src/services/signature.js";

describe("webhook HMAC signing & verification", () => {
  const rawBody = JSON.stringify({ paymentId: "pay_123", amount: 4999 });
  const now = 1796400000;

  it("signs and verifies payload with constant-time check", () => {
    const secret = "whsec_test_secret_1";
    const header = signWebhookPayload({
      rawBody,
      timestampSeconds: now,
      secrets: [secret]
    });

    expect(header).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(
      verifyRelayForgeSignature({
        rawBody: Buffer.from(rawBody, "utf8"),
        timestampHeader: String(now),
        signatureHeader: header,
        secret,
        nowSeconds: now + 10
      })
    ).toBe(true);
  });

  it("verifies when multiple comma-separated signatures are present during rotation", () => {
    const oldSecret = "whsec_old";
    const newSecret = "whsec_new";
    const header = signWebhookPayload({
      rawBody,
      timestampSeconds: now,
      secrets: [newSecret, oldSecret]
    });

    expect(header.split(",")).toHaveLength(2);
    expect(
      verifyRelayForgeSignature({
        rawBody,
        timestampHeader: String(now),
        signatureHeader: header,
        secret: oldSecret,
        nowSeconds: now
      })
    ).toBe(true);
    expect(
      verifyRelayForgeSignature({
        rawBody,
        timestampHeader: String(now),
        signatureHeader: header,
        secret: newSecret,
        nowSeconds: now
      })
    ).toBe(true);
  });

  it("rejects tampered body, wrong secret, and expired timestamp", () => {
    const secret = "whsec_test_secret";
    const header = signWebhookPayload({
      rawBody,
      timestampSeconds: now,
      secrets: [secret]
    });

    expect(
      verifyRelayForgeSignature({
        rawBody: '{"paymentId":"pay_123","amount":1}',
        timestampHeader: String(now),
        signatureHeader: header,
        secret,
        nowSeconds: now
      })
    ).toBe(false);

    expect(
      verifyRelayForgeSignature({
        rawBody,
        timestampHeader: String(now),
        signatureHeader: header,
        secret: "whsec_wrong",
        nowSeconds: now
      })
    ).toBe(false);

    expect(
      verifyRelayForgeSignature({
        rawBody,
        timestampHeader: String(now),
        signatureHeader: header,
        secret,
        toleranceSeconds: 300,
        nowSeconds: now + 301
      })
    ).toBe(false);
  });
});
