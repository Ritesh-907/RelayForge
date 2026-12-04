import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { getPrisma } from "../../src/infrastructure/database/prisma.js";
import { TenantRepository } from "../../src/modules/tenants/tenant.repository.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "./setup.js";

describe("Endpoints API & Tenant Isolation", () => {
  let tenantAKey = "";
  let tenantBKey = "";
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    configureTestEnv();
    app = createApp();
  });

  beforeEach(async () => {
    await resetDatabase();
    const tenantRepo = new TenantRepository(getPrisma());
    const tenantA = await tenantRepo.createTenantWithApiKey("Tenant A");
    const tenantB = await tenantRepo.createTenantWithApiKey("Tenant B");
    tenantAKey = tenantA.rawApiKey;
    tenantBKey = tenantB.rawApiKey;
  });

  afterAll(async () => {
    await teardownConnections();
  });

  it("rejects unauthenticated or invalid Bearer tokens with 401", async () => {
    const missing = await request(app).get("/api/v1/endpoints");
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe("UNAUTHORIZED");

    const invalid = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", "Bearer rf_live_bogus_key");
    expect(invalid.status).toBe(401);
  });

  it("registers an endpoint, returns secret once, and omits secret on GET/PATCH", async () => {
    const createRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({
        url: "https://example.com/webhooks/orders",
        description: "Orders hook",
        maxAttempts: 5,
        timeoutMs: 4000
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.id).toMatch(/^end_/);
    expect(createRes.body.data.secret).toMatch(/^whsec_/);
    expect(createRes.body.data.status).toBe("ACTIVE");
    expect(createRes.body.data.maxAttempts).toBe(5);

    const endpointId = createRes.body.data.id as string;

    const getRes = await request(app)
      .get(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.secret).toBeUndefined();
    expect(getRes.body.data.activeSecretVersion).toBe(1);

    const listRes = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0].secret).toBeUndefined();

    const patchRes = await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ status: "PAUSED", description: "Maintenance" });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.status).toBe("PAUSED");
    expect(patchRes.body.data.description).toBe("Maintenance");
    expect(patchRes.body.data.secret).toBeUndefined();
  });

  it("rejects SSRF targets on creation and update", async () => {
    const ssrfRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "http://169.254.169.254/latest/meta-data" });

    expect(ssrfRes.status).toBe(422);
    expect(ssrfRes.body.error.code).toBe("SSRF_TARGET_REJECTED");

    const createRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/hook" });
    expect(createRes.status).toBe(201);

    const patchSsrf = await request(app)
      .patch(`/api/v1/endpoints/${createRes.body.data.id}`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "http://127.0.0.1:8080/internal" });
    expect(patchSsrf.status).toBe(422);
    expect(patchSsrf.body.error.code).toBe("SSRF_TARGET_REJECTED");
  });

  it("enforces strict cross-tenant isolation", async () => {
    const createRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/tenant-a" });
    expect(createRes.status).toBe(201);
    const endpointId = createRes.body.data.id as string;

    const bList = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(bList.status).toBe(200);
    expect(bList.body.data).toHaveLength(0);

    const bGet = await request(app)
      .get(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(bGet.status).toBe(404);

    const bPatch = await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantBKey}`)
      .send({ status: "DISABLED" });
    expect(bPatch.status).toBe(404);

    const bDelete = await request(app)
      .delete(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(bDelete.status).toBe(404);
  });

  it("soft-archives endpoint and blocks subsequent updates", async () => {
    const createRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/archive-me" });
    const endpointId = createRes.body.data.id as string;

    const delRes = await request(app)
      .delete(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.status).toBe("ARCHIVED");

    const patchAfterArchive = await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ status: "ACTIVE" });
    expect(patchAfterArchive.status).toBe(409);
  });
});
