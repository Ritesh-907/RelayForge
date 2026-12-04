import type { LookupAddress } from "node:dns";
import { describe, expect, it } from "vitest";
import {
  createSsrfSafeLookup,
  SsrfBlockedError
} from "../../src/services/destination-validator.js";
import { WebhookSender } from "../../src/services/webhook-sender.js";

function callLookupOne(
  lookup: ReturnType<typeof createSsrfSafeLookup>,
  host: string
): Promise<{ address: string; family: number }> {
  return new Promise((resolve, reject) => {
    lookup(host, { family: 0 }, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address: String(address), family });
    });
  });
}

function callLookupAll(
  lookup: ReturnType<typeof createSsrfSafeLookup>,
  host: string
): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    lookup(host, { all: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses as unknown as LookupAddress[]);
    });
  });
}

describe("createSsrfSafeLookup & WebhookSender SSRF enforcement", () => {
  it("pins validated public IP addresses for single and all lookups", async () => {
    const lookup = createSsrfSafeLookup({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }]
    });

    const single = await callLookupOne(lookup, "webhooks.example.com");
    expect(single).toEqual({ address: "93.184.216.34", family: 4 });

    const all = await callLookupAll(lookup, "webhooks.example.com");
    expect(all).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("blocks DNS rebinding or dual-record responses containing private IPs", async () => {
    const lookup = createSsrfSafeLookup({
      dnsLookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 }
      ]
    });

    await expect(
      callLookupOne(lookup, "rebind.attacker.test")
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("blocks localhost, internal suffixes, and IPv4-mapped loopback literals", async () => {
    const lookup = createSsrfSafeLookup();

    await expect(callLookupOne(lookup, "localhost")).rejects.toBeInstanceOf(
      SsrfBlockedError
    );
    await expect(
      callLookupOne(lookup, "service.internal")
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      callLookupOne(lookup, "::ffff:127.0.0.1")
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("returns SSRF_BLOCKED from WebhookSender when private targets are disallowed", async () => {
    const sender = new WebhookSender();
    try {
      const res = await sender.send({
        url: "http://169.254.169.254/latest/meta-data",
        eventId: "evt_1",
        deliveryId: "dlv_1",
        attemptNumber: 1,
        rawBody: '{"ok":true}',
        secrets: ["whsec_test"],
        timeoutMs: 2000,
        allowPrivateTargets: false
      });

      expect(res.ok).toBe(false);
      expect(res.httpStatus).toBeNull();
      expect(res.errorCode).toBe("SSRF_BLOCKED");
    } finally {
      await sender.close();
    }
  });
});
