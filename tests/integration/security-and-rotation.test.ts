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
import { verifyRelayForgeSignature } from "../../src/services/signature.js";
import { DeliveryWorker } from "../../src/workers/delivery.worker.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "./setup.js";

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 6000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Phase 5: Redirect Blocking, Delivery SSRF, Secret Rotation & Rate Limiting", () => {
  let app: ReturnType<typeof createApp>;
  let tenantAKey = "";
  let tenantBKey = "";

  let server: http.Server;
  let baseUrl = "";
  let redirectTargetHits = 0;
  let capturedWebhooks: Array<{
    signature: string;
    timestamp: string;
    rawBody: string;
  }> = [];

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

    queueRedis = createRedisConnection("phase5-queue");
    workerRedis = createRedisConnection("phase5-worker");
    queue = createDeliveryQueue(queueRedis);

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/redirect") {
          res.statusCode = 302;
          res.setHeader("Location", `${baseUrl}/internal-target`);
          res.end("redirecting");
          return;
        }
        if (req.url === "/internal-target") {
          redirectTargetHits += 1;
          res.statusCode = 200;
          res.end("should never be reached");
          return;
        }
        capturedWebhooks.push({
          signature: String(req.headers["x-relayforge-signature"] ?? ""),
          timestamp: String(req.headers["x-relayforge-timestamp"] ?? ""),
          rawBody: Buffer.concat(chunks).toString("utf8")
        });
        res.statusCode = 200;
        res.end("ok");
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(async () => {
    redirectTargetHits = 0;
    capturedWebhooks = [];
    process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = "true";
    delete process.env.RATE_LIMIT_MAX_REQUESTS;
    resetEnvCacheForTesting();

    await resetDatabase();
    await queue.obliterate({ force: true });

    const redis = getRedis();
    if (redis.status === "wait") {
      await redis.connect();
    }
    const rlKeys = await redis.keys("rl:*");
    if (rlKeys.length > 0) {
      await redis.del(...rlKeys);
    }

    const tenantRepo = new TenantRepository(getPrisma());
    const tA = await tenantRepo.createTenantWithApiKey("Tenant A");
    const tB = await tenantRepo.createTenantWithApiKey("Tenant B");
    tenantAKey = tA.rawApiKey;
    tenantBKey = tB.rawApiKey;

    dispatcher = new OutboxDispatcher(getPrisma(), queue, {
      pollIntervalMs: 30,
      batchSize: 50
    });
    worker = new DeliveryWorker(getPrisma(), workerRedis, { concurrency: 5 });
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
    delete process.env.RATE_LIMIT_MAX_REQUESTS;
    resetEnvCacheForTesting();
  });

  it("does not follow HTTP 302 redirects and dead-letters with HTTP_REDIRECT_BLOCKED", async () => {
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: `${baseUrl}/redirect`, maxAttempts: 4 });

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "redirect.test", payload: { id: 1 } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DEAD_LETTERED";
    });

    expect(redirectTargetHits).toBe(0);
    const attempt = await getPrisma().deliveryAttempt.findFirstOrThrow({
      where: { deliveryId }
    });
    expect(attempt.httpStatus).toBe(302);
    expect(attempt.errorCode).toBe("HTTP_REDIRECT_BLOCKED");
    expect(attempt.outcome).toBe("NON_RETRYABLE_FAILURE");
  });

  it("dead-letters with SECURITY_BLOCKED when delivery target violates SSRF policy", async () => {
    const epRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: `${baseUrl}/hook` });
    const endpointId = epRes.body.data.id as string;

    // Simulate endpoint pointing to cloud metadata IP while SSRF protection is active
    await getPrisma().endpoint.update({
      where: { id: endpointId },
      data: { url: "http://169.254.169.254/latest/meta-data" }
    });

    process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = "false";
    resetEnvCacheForTesting();

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "ssrf.delivery", payload: { test: true } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DEAD_LETTERED";
    });

    const attempt = await getPrisma().deliveryAttempt.findFirstOrThrow({
      where: { deliveryId }
    });
    expect(attempt.outcome).toBe("SECURITY_BLOCKED");
    expect(attempt.errorCode).toBe("SSRF_BLOCKED");
  });

  it("rotates secrets with overlapping dual-signature grace period and expires old secret cleanly", async () => {
    const epRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: `${baseUrl}/hook` });
    const endpointId = epRes.body.data.id as string;
    const secretV1 = epRes.body.data.secret as string;

    // Cross-tenant rotate fails with 404
    const foreignRotate = await request(app)
      .post(`/api/v1/endpoints/${endpointId}/rotate-secret`)
      .set("Authorization", `Bearer ${tenantBKey}`)
      .send({});
    expect(foreignRotate.status).toBe(404);

    // Owner rotate succeeds
    const rotateRes = await request(app)
      .post(`/api/v1/endpoints/${endpointId}/rotate-secret`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ gracePeriodHours: 12 });
    expect(rotateRes.status).toBe(200);
    expect(rotateRes.body.data.secretVersion).toBe(2);
    const secretV2 = rotateRes.body.data.secret as string;
    expect(secretV2).toMatch(/^whsec_/);
    expect(secretV2).not.toBe(secretV1);

    // Publish event during overlap window -> signed with BOTH secrets
    const evt1 = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "rotation.overlap", payload: { step: 1 } });
    const dlv1 = evt1.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({ where: { id: dlv1 } });
      return row?.status === "DELIVERED";
    });

    expect(capturedWebhooks).toHaveLength(1);
    const hook1 = capturedWebhooks[0]!;
    expect(hook1.signature.split(",")).toHaveLength(2);
    expect(
      verifyRelayForgeSignature({
        rawBody: hook1.rawBody,
        timestampHeader: hook1.timestamp,
        signatureHeader: hook1.signature,
        secret: secretV1
      })
    ).toBe(true);
    expect(
      verifyRelayForgeSignature({
        rawBody: hook1.rawBody,
        timestampHeader: hook1.timestamp,
        signatureHeader: hook1.signature,
        secret: secretV2
      })
    ).toBe(true);

    // Expire V1 secret -> next delivery signed ONLY with V2
    await getPrisma().endpointSecret.updateMany({
      where: { endpointId, version: 1 },
      data: { expiresAt: new Date(Date.now() - 1000) }
    });

    const evt2 = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "rotation.expired", payload: { step: 2 } });
    const dlv2 = evt2.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({ where: { id: dlv2 } });
      return row?.status === "DELIVERED";
    });

    expect(capturedWebhooks).toHaveLength(2);
    const hook2 = capturedWebhooks[1]!;
    expect(hook2.signature.split(",")).toHaveLength(1);
    expect(
      verifyRelayForgeSignature({
        rawBody: hook2.rawBody,
        timestampHeader: hook2.timestamp,
        signatureHeader: hook2.signature,
        secret: secretV1
      })
    ).toBe(false);
    expect(
      verifyRelayForgeSignature({
        rawBody: hook2.rawBody,
        timestampHeader: hook2.timestamp,
        signatureHeader: hook2.signature,
        secret: secretV2
      })
    ).toBe(true);
  });

  it("enforces per-tenant Redis rate limiting with 429 RATE_LIMIT_EXCEEDED", async () => {
    process.env.RATE_LIMIT_MAX_REQUESTS = "3";
    resetEnvCacheForTesting();

    for (let i = 0; i < 3; i++) {
      const okRes = await request(app)
        .get("/api/v1/endpoints")
        .set("Authorization", `Bearer ${tenantAKey}`);
      expect(okRes.status).toBe(200);
      expect(okRes.headers["ratelimit-limit"]).toBe("3");
    }

    const blockedRes = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.body.error.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(blockedRes.headers["retry-after"]).toBeDefined();

    // Tenant B maintains an independent quota
    const tenantBRes = await request(app)
      .get("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(tenantBRes.status).toBe(200);
  });
});
