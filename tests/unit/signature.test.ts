import { describe, expect, it } from "vitest";
import {
  decryptSecret,
  encryptSecret,
  generateApiKey,
  generateEndpointSecret,
  hashApiKey
} from "../../src/services/signature.js";

const TEST_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("signature and secret helpers", () => {
  it("generates unique endpoint secrets with whsec_ prefix", () => {
    const s1 = generateEndpointSecret();
    const s2 = generateEndpointSecret();
    expect(s1.startsWith("whsec_")).toBe(true);
    expect(s1.length).toBeGreaterThan(30);
    expect(s1).not.toBe(s2);
  });

  it("encrypts and decrypts secrets via AES-256-GCM", () => {
    const plaintext = generateEndpointSecret();
    const encrypted = encryptSecret(plaintext, TEST_KEY);
    expect(encrypted).not.toContain(plaintext);
    expect(decryptSecret(encrypted, TEST_KEY)).toBe(plaintext);
  });

  it("rejects tampered ciphertext", () => {
    const encrypted = encryptSecret("whsec_secret_value", TEST_KEY);
    const parts = encrypted.split(":");
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]!.slice(0, -2)}aa`;
    expect(() => decryptSecret(tampered, TEST_KEY)).toThrow();
  });

  it("generates API keys with deterministic SHA-256 hash", () => {
    const generated = generateApiKey();
    expect(generated.rawKey.startsWith(generated.keyPrefix)).toBe(true);
    expect(hashApiKey(generated.rawKey)).toBe(generated.keyHash);
    expect(generated.keyHash).toHaveLength(64);
  });
});
