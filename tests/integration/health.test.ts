import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { configureTestEnv, teardownConnections } from "./setup.js";

describe("Health & Readiness endpoints", () => {
  beforeAll(() => {
    configureTestEnv();
  });

  afterAll(async () => {
    await teardownConnections();
  });

  it("GET /health returns 200 ok", async () => {
    const app = createApp();
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.service).toBe("relayforge-api");
  });

  it("GET /ready returns 200 when PostgreSQL and Redis are reachable", async () => {
    const app = createApp();
    const res = await request(app).get("/ready");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ready");
    expect(res.body.checks.postgres.status).toBe("up");
    expect(res.body.checks.redis.status).toBe("up");
  });
});
