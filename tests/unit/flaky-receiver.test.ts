import { afterEach, describe, expect, it } from "vitest";
import { signWebhookPayload } from "../../src/services/signature.js";
import {
  startFlakyReceiver,
  type FlakyReceiverHandle
} from "../../tools/flaky-receiver/server.js";

describe("flaky-receiver deterministic modes", () => {
  let receiver: FlakyReceiverHandle | null = null;

  afterEach(async () => {
    if (receiver) {
      await receiver.close();
      receiver = null;
    }
  });

  it("supports fail_first_n, rate_limit_429, control endpoint, and HMAC verification", async () => {
    const secret = "whsec_flaky_test";
    receiver = await startFlakyReceiver(0, {
      mode: "fail_first_n",
      failCount: 2,
      verifySecret: secret
    });

    const sendSigned = async () => {
      const body = JSON.stringify({ ok: true });
      const ts = Math.floor(Date.now() / 1000);
      const sig = signWebhookPayload({
        rawBody: body,
        timestampSeconds: ts,
        secrets: [secret]
      });
      return fetch(receiver!.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-relayforge-timestamp": String(ts),
          "x-relayforge-signature": sig
        },
        body
      });
    };

    expect((await sendSigned()).status).toBe(500);
    expect((await sendSigned()).status).toBe(500);
    expect((await sendSigned()).status).toBe(200);

    // Switch via /__control to rate_limit_429
    const base = `http://127.0.0.1:${receiver.port}`;
    await fetch(`${base}/__control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "rate_limit_429",
        failCount: 1,
        retryAfterSeconds: 3
      })
    });

    const limited = await sendSigned();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("3");
    expect((await sendSigned()).status).toBe(200);

    const stats = (await (await fetch(`${base}/__stats`)).json()) as {
      totalRequests: number;
      requests: Array<{ signatureValid: boolean }>;
    };
    expect(stats.totalRequests).toBe(5);
    expect(stats.requests.every((r) => r.signatureValid === true)).toBe(true);
  });
});
