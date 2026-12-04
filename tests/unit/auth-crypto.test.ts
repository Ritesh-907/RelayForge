import { describe, expect, it } from "vitest";
import { loginSchema, signupSchema } from "../../src/modules/auth/auth.schema.js";
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken
} from "../../src/services/jwt.js";
import {
  hashPassword,
  runDummyPasswordCheck,
  verifyPassword
} from "../../src/services/password.js";

const SECRET = "super-secret-jwt-key-with-at-least-32-chars";

describe("password hashing & JWT helpers", () => {
  it("hashes and verifies passwords with scrypt in constant time", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("correct-horse-battery-staple", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
    expect(await verifyPassword("any", "invalid-format")).toBe(false);
    await expect(runDummyPasswordCheck("any")).resolves.toBeUndefined();
  });

  it("signs and verifies HS256 JWTs and rejects tampering, expiry, and alg=none", () => {
    const now = 1796400000;
    const token = signAccessToken({
      userId: "usr_1",
      tenantId: "ten_1",
      role: "OWNER",
      secret: SECRET,
      ttlSeconds: 900,
      nowSeconds: now
    });

    const claims = verifyAccessToken(token, SECRET, now + 100);
    expect(claims.sub).toBe("usr_1");
    expect(claims.tenantId).toBe("ten_1");
    expect(claims.role).toBe("OWNER");

    // Expired
    expect(() => verifyAccessToken(token, SECRET, now + 900)).toThrow();

    // Wrong secret
    expect(() =>
      verifyAccessToken(token, `${SECRET}-wrong`, now + 10)
    ).toThrow();

    // alg: none attack
    const [, payloadB64] = token.split(".");
    const noneHeader = Buffer.from(
      JSON.stringify({ alg: "none", typ: "JWT" })
    ).toString("base64url");
    expect(() =>
      verifyAccessToken(`${noneHeader}.${payloadB64}.`, SECRET, now + 10)
    ).toThrow();
  });

  it("generates opaque refresh tokens with deterministic SHA-256 hashes", () => {
    const t = generateRefreshToken();
    expect(t.rawToken.startsWith("rf_rtk_")).toBe(true);
    expect(hashRefreshToken(t.rawToken)).toBe(t.tokenHash);
  });

  it("validates signup and login schemas and normalizes emails", () => {
    const parsedSignup = signupSchema.parse({
      email: "  Alice@Example.COM ",
      password: "strong-password-123",
      name: "Alice"
    });
    expect(parsedSignup.email).toBe("alice@example.com");

    expect(() =>
      signupSchema.parse({
        email: "alice@example.com",
        password: "short",
        name: "Alice"
      })
    ).toThrow();

    const parsedLogin = loginSchema.parse({
      email: "BOB@example.com",
      password: "x"
    });
    expect(parsedLogin.email).toBe("bob@example.com");
  });
});
