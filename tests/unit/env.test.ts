import { describe, expect, it } from "vitest";
import { parseEnv } from "../../src/config/env.js";

const validBase = {
  NODE_ENV: "development",
  PORT: "3000",
  DATABASE_URL: "postgresql://relayforge:relayforge@localhost:5432/relayforge",
  REDIS_URL: "redis://localhost:6379",
  ENCRYPTION_KEY:
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
};

describe("parseEnv", () => {
  it("parses valid configuration with secure defaults", () => {
    const cfg = parseEnv(validBase);
    expect(cfg.NODE_ENV).toBe("development");
    expect(cfg.PORT).toBe(3000);
    expect(cfg.ALLOW_PRIVATE_WEBHOOK_TARGETS).toBe(false);
    expect(cfg.DEFAULT_MAX_ATTEMPTS).toBe(6);
  });

  it("rejects invalid ENCRYPTION_KEY length", () => {
    expect(() =>
      parseEnv({ ...validBase, ENCRYPTION_KEY: "abcd" })
    ).toThrowError(/ENCRYPTION_KEY/);
  });

  it("rejects ALLOW_PRIVATE_WEBHOOK_TARGETS=true in production", () => {
    expect(() =>
      parseEnv({
        ...validBase,
        NODE_ENV: "production",
        ALLOW_PRIVATE_WEBHOOK_TARGETS: "true"
      })
    ).toThrowError(/ALLOW_PRIVATE_WEBHOOK_TARGETS/);
  });
});
