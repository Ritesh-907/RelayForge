import { describe, expect, it } from "vitest";
import {
  isBlockedIpAddress,
  validateDestinationUrl
} from "../../src/services/destination-validator.js";

describe("isBlockedIpAddress", () => {
  it("blocks private, loopback, link-local, CGNAT, multicast, and IPv4-mapped IPv6 addresses", () => {
    const blocked = [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.5.4",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "224.0.0.1",
      "0.0.0.0",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254"
    ];

    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `Expected ${ip} to be blocked`).toBe(true);
    }
  });

  it("allows public unicast IPv4 and IPv6 addresses", () => {
    expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
    expect(isBlockedIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });
});

describe("validateDestinationUrl", () => {
  const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

  it("accepts valid https URL resolving to a public IP", async () => {
    const parsed = await validateDestinationUrl(
      "https://webhooks.example.com/hook",
      { dnsLookup: publicDns }
    );
    expect(parsed.hostname).toBe("webhooks.example.com");
  });

  it("rejects non-http/https schemes", async () => {
    await expect(
      validateDestinationUrl("file:///etc/passwd", { dnsLookup: publicDns })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("rejects embedded URL credentials", async () => {
    await expect(
      validateDestinationUrl("https://user:pass@webhooks.example.com/hook", {
        dnsLookup: publicDns
      })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("rejects localhost and internal hostnames", async () => {
    await expect(
      validateDestinationUrl("http://localhost:8080/hook")
    ).rejects.toMatchObject({ code: "SSRF_TARGET_REJECTED" });

    await expect(
      validateDestinationUrl("http://metadata.internal/latest")
    ).rejects.toMatchObject({ code: "SSRF_TARGET_REJECTED" });
  });

  it("rejects hostnames that resolve to private/metadata IPs", async () => {
    await expect(
      validateDestinationUrl("https://rebind.attacker.test/hook", {
        dnsLookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "169.254.169.254", family: 4 }
        ]
      })
    ).rejects.toMatchObject({ code: "SSRF_TARGET_REJECTED" });
  });

  it("allows localhost when allowPrivateTargets=true", async () => {
    const parsed = await validateDestinationUrl("http://127.0.0.1:4001/hook", {
      allowPrivateTargets: true
    });
    expect(parsed.hostname).toBe("127.0.0.1");
  });
});
