import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { resetEnvCacheForTesting } from "../../src/config/env.js";
import { getPrisma } from "../../src/infrastructure/database/prisma.js";
import { getRedis } from "../../src/infrastructure/redis/client.js";
import { generateId } from "../../src/shared/ids.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "./setup.js";

describe("User Auth, JWT Unified Access, Refresh Rotation, API Keys & CORS", () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    configureTestEnv();
    app = createApp();
  });

  beforeEach(async () => {
    delete process.env.AUTH_RATE_LIMIT_MAX_REQUESTS;
    delete process.env.CORS_ALLOWED_ORIGINS;
    resetEnvCacheForTesting();

    await resetDatabase();
    const redis = getRedis();
    if (redis.status === "wait") {
      await redis.connect();
    }
    const rlKeys = await redis.keys("rl:*");
    if (rlKeys.length > 0) await redis.del(...rlKeys);
  });

  afterAll(async () => {
    delete process.env.AUTH_RATE_LIMIT_MAX_REQUESTS;
    delete process.env.CORS_ALLOWED_ORIGINS;
    resetEnvCacheForTesting();
    await teardownConnections();
  });

  it("registers user + tenant workspace, logs in, and accesses /me and tenant APIs via JWT", async () => {
    const signupRes = await request(app)
      .post("/api/v1/auth/signup")
      .send({
        email: "alice@example.com",
        password: "super-secure-password",
        name: "Alice",
        tenantName: "Alice Store"
      });

    expect(signupRes.status).toBe(201);
    expect(signupRes.body.data.user.email).toBe("alice@example.com");
    expect(signupRes.body.data.tenant.name).toBe("Alice Store");
    expect(signupRes.body.data.tenant.role).toBe("OWNER");
    expect(signupRes.body.data.accessToken).toBeDefined();
    expect(signupRes.body.data.refreshToken).toMatch(/^rf_rtk_/);

    // Duplicate email -> 409 CONFLICT
    const dupRes = await request(app)
      .post("/api/v1/auth/signup")
      .send({
        email: "ALICE@example.com",
        password: "super-secure-password",
        name: "Alice 2"
      });
    expect(dupRes.status).toBe(409);

    // Wrong password -> 401
    const badLogin = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "alice@example.com", password: "wrong" });
    expect(badLogin.status).toBe(401);

    // Valid login
    const loginRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "alice@example.com", password: "super-secure-password" });
    expect(loginRes.status).toBe(200);
    const jwt = loginRes.body.data.accessToken as string;

    // /me with JWT
    const meRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${jwt}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.memberships).toHaveLength(1);

    // Use JWT directly on /api/v1/endpoints & /api/v1/events
    const epRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${jwt}`)
      .send({ url: "https://example.com/jwt-hook" });
    expect(epRes.status).toBe(201);

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${jwt}`)
      .send({ eventType: "user.signed_up", payload: { ok: true } });
    expect(evtRes.status).toBe(202);
    expect(evtRes.body.data.deliveryCount).toBe(1);

    // Cross-tenant X-Tenant-Id spoofing is rejected with 401
    const spoofRes = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${jwt}`)
      .set("X-Tenant-Id", "ten_non_member");
    expect(spoofRes.status).toBe(401);
  });

  it("rotates refresh tokens, detects token reuse, and revokes on logout", async () => {
    const signupRes = await request(app)
      .post("/api/v1/auth/signup")
      .send({
        email: "bob@example.com",
        password: "strong-password-123",
        name: "Bob"
      });
    const rt1 = signupRes.body.data.refreshToken as string;

    // Rotate once -> succeeds
    const refresh1 = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: rt1 });
    expect(refresh1.status).toBe(200);
    const rt2 = refresh1.body.data.refreshToken as string;
    expect(rt2).not.toBe(rt1);

    // Reusing old rt1 triggers reuse detection and revokes rt2 as well!
    const reuseRes = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: rt1 });
    expect(reuseRes.status).toBe(401);

    const rt2AfterReuse = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: rt2 });
    expect(rt2AfterReuse.status).toBe(401);

    // Login again and verify /logout revokes token
    const login2 = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "bob@example.com", password: "strong-password-123" });
    const rt3 = login2.body.data.refreshToken as string;

    const logoutRes = await request(app)
      .post("/api/v1/auth/logout")
      .send({ refreshToken: rt3 });
    expect(logoutRes.status).toBe(200);

    const refreshAfterLogout = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: rt3 });
    expect(refreshAfterLogout.status).toBe(401);
  });

  it("lets OWNER/ADMIN manage tenant API keys and blocks MEMBER role from key management", async () => {
    const signupRes = await request(app)
      .post("/api/v1/auth/signup")
      .send({
        email: "owner@example.com",
        password: "owner-password-123",
        name: "Owner"
      });
    const ownerJwt = signupRes.body.data.accessToken as string;
    const tenantId = signupRes.body.data.tenant.id as string;

    const createKeyRes = await request(app)
      .post("/api/v1/auth/api-keys")
      .set("Authorization", `Bearer ${ownerJwt}`)
      .send({ name: "ci-pipeline" });
    expect(createKeyRes.status).toBe(201);
    const rawKey = createKeyRes.body.data.apiKey as string;
    const keyId = createKeyRes.body.data.id as string;

    // API key cannot call /auth/me (requires user JWT)
    const meWithApiKey = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${rawKey}`);
    expect(meWithApiKey.status).toBe(401);

    // API key works on tenant endpoints
    const epListWithKey = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`);
    expect(epListWithKey.status).toBe(200);

    // Revoke key -> subsequent calls fail with 401
    const revokeRes = await request(app)
      .delete(`/api/v1/auth/api-keys/${keyId}`)
      .set("Authorization", `Bearer ${ownerJwt}`);
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${rawKey}`);
    expect(afterRevoke.status).toBe(401);

    // Add a MEMBER user and confirm 403 on key creation
    const memberSignup = await request(app)
      .post("/api/v1/auth/signup")
      .send({
        email: "member@example.com",
        password: "member-password-123",
        name: "Member"
      });
    const memberId = memberSignup.body.data.user.id as string;
    const memberJwt = memberSignup.body.data.accessToken as string;

    await getPrisma().tenantMembership.create({
      data: {
        id: generateId("mem"),
        userId: memberId,
        tenantId,
        role: "MEMBER"
      }
    });

    const memberKeyAttempt = await request(app)
      .post("/api/v1/auth/api-keys")
      .set("Authorization", `Bearer ${memberJwt}`)
      .set("X-Tenant-Id", tenantId)
      .send({ name: "unauthorized" });
    expect(memberKeyAttempt.status).toBe(403);
  });

  it("rate-limits auth endpoints by IP and applies env-configured CORS origins", async () => {
    process.env.AUTH_RATE_LIMIT_MAX_REQUESTS = "2";
    process.env.CORS_ALLOWED_ORIGINS = "https://dashboard.example.com";
    resetEnvCacheForTesting();

    const corsPreflight = await request(app)
      .options("/api/v1/auth/login")
      .set("Origin", "https://dashboard.example.com");
    expect(corsPreflight.status).toBe(204);
    expect(corsPreflight.headers["access-control-allow-origin"]).toBe(
      "https://dashboard.example.com"
    );

    await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "none@example.com", password: "x" });
    await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "none@example.com", password: "x" });

    const limited = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "none@example.com", password: "x" });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMIT_EXCEEDED");
  });
});
