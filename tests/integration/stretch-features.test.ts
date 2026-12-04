import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";
import { createApp } from "../../src/api/app.js";
import { resetEnvCacheForTesting } from "../../src/config/env.js";
import { getPrisma } from "../../src/infrastructure/database/prisma.js";
import { createRedisConnection, getRedis } from "../../src/infrastructure/redis/client.js";
import { TenantRepository } from "../../src/modules/tenants/tenant.repository.js";
import { OutboxDispatcher } from "../../src/queue/outbox-dispatcher.js";
import { createDeliveryQueue } from "../../src/queue/queues.js";
import type { RetryPolicyConfig } from "../../src/services/retry-policy.js";
import { DeliveryWorker } from "../../src/workers/delivery.worker.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "./setup.js";

const FAST_POLICY: RetryPolicyConfig = {
  baseDelayMs: 40,
  multiplier: 2,
  maxDelayMs: 120,
  jitterMaxMs: 10,
  maxRetryAfterMs: 300
};

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 8000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Stretch Features: Subscriptions, Endpoint Rate Limit, Circuit Breaker, Admin & Metrics", () => {
  let app: ReturnType<typeof createApp>;
  let apiKey = "";

  let server: http.Server;
  let baseUrl = "";
  let statusToReturn = 200;
  let receivedPaths: string[] = [];

  let queueRedis: ReturnType<typeof createRedisConnection>;
  let workerRedis: ReturnType<typeof createRedisConnection>;
  let queue: ReturnType<typeof createDeliveryQueue>;
  let dispatcher: OutboxDispatcher;
  let worker: DeliveryWorker;

  beforeAll(async () => {
    process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = "true";
    configureTestEnv();
    resetEnvCacheForTesting();
    app = createApp();

    queueRedis = createRedisConnection("stretch-queue");
    workerRedis = createRedisConnection("stretch-worker");
    queue = createDeliveryQueue(queueRedis);

    server = http.createServer((req, res) => {
      req.on("data", () => undefined);
      req.on("end", () => {
        receivedPaths.push(req.url ?? "/");
        res.statusCode = statusToReturn;
        res.end(statusToReturn >= 400 ? "error" : "ok");
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(async () => {
    statusToReturn = 200;
    receivedPaths = [];
    delete process.env.ADMIN_API_KEY;
    resetEnvCacheForTesting();

    await resetDatabase();
    await queue.obliterate({ force: true });

    const redis = getRedis();
    if (redis.status === "wait") {
      await redis.connect();
    }
    const keys = await redis.keys("ep_rl:*");
    if (keys.length > 0) await redis.del(...keys);

    const tenantRepo = new TenantRepository(getPrisma());
    const t = await tenantRepo.createTenantWithApiKey("Stretch Tenant");
    apiKey = t.rawApiKey;

    dispatcher = new OutboxDispatcher(getPrisma(), queue, {
      pollIntervalMs: 30,
      batchSize: 50
    });
    worker = new DeliveryWorker(getPrisma(), workerRedis, {
      concurrency: 5,
      retryPolicy: FAST_POLICY,
      circuitFailureThreshold: 2,
      circuitCooldownMs: 350
    });
    dispatcher.start();
  });

  afterEach(async () => {
    await dispatcher.stop();
    await worker.close();
  });

  afterAll(async () => {
    await queue.close();
    await Promise.allSettled([
      queueRedis.quit(),
      workerRedis.quit(),
      new Promise<void>((resolve) => server.close(() => resolve())),
      teardownConnections()
    ]);
    process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = "false";
    delete process.env.ADMIN_API_KEY;
    resetEnvCacheForTesting();
  });

  it("fans out events only to ACTIVE endpoints matching eventTypes subscription", async () => {
    const epPay = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ url: `${baseUrl}/pay`, eventTypes: ["payment.*"] });

    const epOrder = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ url: `${baseUrl}/order`, eventTypes: ["order.created"] });

    const epAll = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ url: `${baseUrl}/all` });

    expect(epPay.body.data.eventTypes).toEqual(["payment.*"]);
    expect(epAll.body.data.eventTypes).toEqual([]);

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ eventType: "payment.succeeded", payload: { amount: 100 } });

    expect(evtRes.status).toBe(202);
    expect(evtRes.body.data.deliveryCount).toBe(2);
    const targetIds = evtRes.body.data.deliveries.map(
      (d: { endpointId: string }) => d.endpointId
    );
    expect(targetIds).toContain(epPay.body.data.id);
    expect(targetIds).toContain(epAll.body.data.id);
    expect(targetIds).not.toContain(epOrder.body.data.id);
  });

  it("defers outbound deliveries exceeding per-endpoint rateLimitPerSec without consuming attemptCount", async () => {
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ url: `${baseUrl}/rate-limited`, rateLimitPerSec: 1 });

    const [e1, e2] = await Promise.all([
      request(app)
        .post("/api/v1/events")
        .set("Authorization", `Bearer ${apiKey}`)
        .send({ eventType: "ping", payload: { seq: 1 } }),
      request(app)
        .post("/api/v1/events")
        .set("Authorization", `Bearer ${apiKey}`)
        .send({ eventType: "ping", payload: { seq: 2 } })
    ]);

    const d1 = e1.body.data.deliveries[0].id as string;
    const d2 = e2.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const rows = await getPrisma().delivery.findMany({
        where: { id: { in: [d1, d2] } }
      });
      return rows.every((r) => r.status === "DELIVERED");
    });

    const rows = await getPrisma().delivery.findMany({
      where: { id: { in: [d1, d2] } }
    });
    expect(rows.map((r) => r.attemptCount)).toEqual([1, 1]);
    expect(receivedPaths).toHaveLength(2);
  });

  it("opens circuit breaker on consecutive failures, recovers via half-open probe, and supports autoDisableThreshold", async () => {
    statusToReturn = 500;
    const epRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ url: `${baseUrl}/cb`, maxAttempts: 1 });
    const endpointId = epRes.body.data.id as string;

    // 2 failing deliveries open the circuit (threshold=2)
    await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ eventType: "cb.fail", payload: { i: 1 } });
    await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ eventType: "cb.fail", payload: { i: 2 } });

    await waitForCondition(async () => {
      const ep = await getPrisma().endpoint.findUnique({
        where: { id: endpointId }
      });
      return ep?.circuitState === "OPEN";
    });

    // While OPEN, switch receiver to 200; next event is deferred until cooldown then probes -> CLOSED
    statusToReturn = 200;
    const beforeCount = receivedPaths.length;
    const evt3 = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ eventType: "cb.recover", payload: { i: 3 } });
    const dlv3 = evt3.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({ where: { id: dlv3 } });
      return d?.status === "DELIVERED";
    });

    const epAfter = await getPrisma().endpoint.findUniqueOrThrow({
      where: { id: endpointId }
    });
    expect(epAfter.circuitState).toBe("CLOSED");
    expect(epAfter.consecutiveFailures).toBe(0);
    expect(receivedPaths.length).toBe(beforeCount + 1);

    // Auto-disable threshold test
    statusToReturn = 500;
    await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ autoDisableThreshold: 2 });

    await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ eventType: "cb.autodisable", payload: { i: 1 } });
    await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ eventType: "cb.autodisable", payload: { i: 2 } });

    await waitForCondition(async () => {
      const ep = await getPrisma().endpoint.findUnique({
        where: { id: endpointId }
      });
      return ep?.status === "DISABLED";
    });

    // Re-enabling via PATCH resets consecutiveFailures & circuitState
    const reEnable = await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ status: "ACTIVE" });
    expect(reEnable.status).toBe(200);
    expect(reEnable.body.data.circuitState).toBe("CLOSED");
    expect(reEnable.body.data.consecutiveFailures).toBe(0);
  });

  it("supports admin tenant creation when ADMIN_API_KEY is set and exposes Prometheus /metrics", async () => {
    const disabledRes = await request(app)
      .post("/api/v1/admin/tenants")
      .send({ name: "New Co" });
    expect(disabledRes.status).toBe(403);

    process.env.ADMIN_API_KEY = "super-secret-admin-key-1234";
    resetEnvCacheForTesting();

    const unauthRes = await request(app)
      .post("/api/v1/admin/tenants")
      .set("X-Admin-Key", "wrong-key")
      .send({ name: "New Co" });
    expect(unauthRes.status).toBe(401);

    const createdRes = await request(app)
      .post("/api/v1/admin/tenants")
      .set("X-Admin-Key", "super-secret-admin-key-1234")
      .send({ name: "New Co", keyName: "ci-key" });
    expect(createdRes.status).toBe(201);
    expect(createdRes.body.data.apiKey).toMatch(/^rf_live_/);

    const epList = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${createdRes.body.data.apiKey}`);
    expect(epList.status).toBe(200);

    const metricsRes = await request(app).get("/metrics");
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers["content-type"]).toContain("text/plain");
    expect(metricsRes.text).toContain("relayforge_process_uptime_seconds");
    expect(metricsRes.text).toContain("relayforge_outbox_unpublished");
    expect(metricsRes.text).toContain("relayforge_http_requests_total");
  });
});
