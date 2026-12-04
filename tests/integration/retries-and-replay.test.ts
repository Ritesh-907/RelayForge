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
import { createRedisConnection } from "../../src/infrastructure/redis/client.js";
import { TenantRepository } from "../../src/modules/tenants/tenant.repository.js";
import { OutboxDispatcher } from "../../src/queue/outbox-dispatcher.js";
import { createDeliveryQueue } from "../../src/queue/queues.js";
import type { RetryPolicyConfig } from "../../src/services/retry-policy.js";
import { DeliveryWorker } from "../../src/workers/delivery.worker.js";
import { StaleLeaseReaper } from "../../src/workers/lease-reaper.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "./setup.js";

const FAST_RETRY_POLICY: RetryPolicyConfig = {
  baseDelayMs: 40,
  multiplier: 2,
  maxDelayMs: 120,
  jitterMaxMs: 15,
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

describe("Phase 4: Retries, Dead-Lettering, Lease Reaper & Replay", () => {
  let app: ReturnType<typeof createApp>;
  let tenantAKey = "";
  let tenantBKey = "";

  let server: http.Server;
  let receiverUrl = "";
  let responder: (attemptIndex: number, res: http.ServerResponse) => void;
  let receivedCount = 0;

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

    queueRedis = createRedisConnection("phase4-queue");
    workerRedis = createRedisConnection("phase4-worker");
    queue = createDeliveryQueue(queueRedis);

    server = http.createServer((req, res) => {
      req.on("data", () => undefined);
      req.on("end", () => {
        receivedCount += 1;
        responder(receivedCount, res);
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    receiverUrl = `http://127.0.0.1:${addr.port}/hook`;
  });

  beforeEach(async () => {
    receivedCount = 0;
    responder = (_idx, res) => {
      res.statusCode = 200;
      res.end("ok");
    };

    await resetDatabase();
    await queue.obliterate({ force: true });

    const tenantRepo = new TenantRepository(getPrisma());
    const tA = await tenantRepo.createTenantWithApiKey("Tenant A");
    const tB = await tenantRepo.createTenantWithApiKey("Tenant B");
    tenantAKey = tA.rawApiKey;
    tenantBKey = tB.rawApiKey;

    dispatcher = new OutboxDispatcher(getPrisma(), queue, {
      pollIntervalMs: 30,
      batchSize: 50
    });
    worker = new DeliveryWorker(getPrisma(), workerRedis, {
      concurrency: 5,
      retryPolicy: FAST_RETRY_POLICY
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
    resetEnvCacheForTesting();
  });

  it("retries temporary HTTP 500s and succeeds on subsequent attempt", async () => {
    responder = (idx, res) => {
      if (idx <= 2) {
        res.statusCode = 500;
        res.end("temporary error");
        return;
      }
      res.statusCode = 200;
      res.end("recovered");
    };

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl, maxAttempts: 5 });

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "payment.retry", payload: { ok: true } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DELIVERED";
    });

    const detail = await request(app)
      .get(`/api/v1/deliveries/${deliveryId}`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.attemptCount).toBe(3);
    expect(detail.body.data.attempts).toHaveLength(3);
    expect(detail.body.data.attempts.map((a: { outcome: string }) => a.outcome)).toEqual([
      "RETRYABLE_FAILURE",
      "RETRYABLE_FAILURE",
      "SUCCEEDED"
    ]);
  });

  it("honors clamped Retry-After on HTTP 429 and eventually succeeds", async () => {
    responder = (idx, res) => {
      if (idx === 1) {
        res.statusCode = 429;
        res.setHeader("Retry-After", "5"); // clamped to maxRetryAfterMs (300ms)
        res.end("slow down");
        return;
      }
      res.statusCode = 200;
      res.end("ok");
    };

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl, maxAttempts: 3 });

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "rate.limited", payload: { id: 1 } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DELIVERED";
    });

    const attempts = await getPrisma().deliveryAttempt.findMany({
      where: { deliveryId },
      orderBy: { attemptNumber: "asc" }
    });
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.httpStatus).toBe(429);
    const delayGap =
      attempts[1]!.startedAt.getTime() - attempts[0]!.finishedAt.getTime();
    expect(delayGap).toBeGreaterThanOrEqual(250);
  });

  it("immediately dead-letters non-retryable HTTP 400 without retrying", async () => {
    responder = (_idx, res) => {
      res.statusCode = 400;
      res.end("bad payload");
    };

    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl, maxAttempts: 5 });

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "bad.request", payload: { id: 1 } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DEAD_LETTERED";
    });

    await new Promise((r) => setTimeout(r, 150));
    expect(receivedCount).toBe(1);
  });

  it("dead-letters after maxAttempts, supports replay with generation increment, and handles concurrent replay races", async () => {
    responder = (_idx, res) => {
      res.statusCode = 500;
      res.end("always failing");
    };

    const epRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl, maxAttempts: 3 });
    const endpointId = epRes.body.data.id as string;

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "payment.dlq", payload: { id: "dlq_1" } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DEAD_LETTERED";
    });

    // Cross-tenant replay returns 404
    const foreignReplay = await request(app)
      .post(`/api/v1/deliveries/${deliveryId}/replay`)
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(foreignReplay.status).toBe(404);

    // Replay when endpoint paused returns 409
    await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ status: "PAUSED" });
    const pausedReplay = await request(app)
      .post(`/api/v1/deliveries/${deliveryId}/replay`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(pausedReplay.status).toBe(409);

    await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ status: "ACTIVE" });

    // Fix receiver before concurrent replay
    responder = (_idx, res) => {
      res.statusCode = 200;
      res.end("replayed ok");
    };

    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/v1/deliveries/${deliveryId}/replay`)
        .set("Authorization", `Bearer ${tenantAKey}`),
      request(app)
        .post(`/api/v1/deliveries/${deliveryId}/replay`)
        .set("Authorization", `Bearer ${tenantAKey}`)
    ]);
    expect([r1.status, r2.status].sort()).toEqual([202, 409]);

    const accepted = r1.status === 202 ? r1 : r2;
    expect(accepted.body.data.generation).toBe(2);
    expect(accepted.body.data.attemptCount).toBe(0);
    expect(accepted.body.data.status).toBe("PENDING");

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DELIVERED";
    });

    // Replaying already-DELIVERED returns 409
    const deliveredReplay = await request(app)
      .post(`/api/v1/deliveries/${deliveryId}/replay`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(deliveredReplay.status).toBe(409);

    // All 4 attempts across Gen 1 and Gen 2 are preserved
    const detail = await request(app)
      .get(`/api/v1/deliveries/${deliveryId}`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(detail.body.data.generation).toBe(2);
    expect(detail.body.data.attempts).toHaveLength(4);
    expect(
      detail.body.data.attempts.map(
        (a: { generation: number; attemptNumber: number; outcome: string }) =>
          `${a.generation}:${a.attemptNumber}:${a.outcome}`
      )
    ).toEqual([
      "1:1:RETRYABLE_FAILURE",
      "1:2:RETRYABLE_FAILURE",
      "1:3:RETRYABLE_FAILURE",
      "2:1:SUCCEEDED"
    ]);
  });

  it("recovers stale PROCESSING deliveries via StaleLeaseReaper", async () => {
    const prisma = getPrisma();
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl, maxAttempts: 3 });

    // Pause dispatcher briefly while we simulate a crashed worker holding a stale lock
    await dispatcher.stop();

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "worker.crash", payload: { crashed: true } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    // Mark initial outbox as published & simulate worker crashing while PROCESSING
    await prisma.outboxEvent.updateMany({
      where: { deliveryId },
      data: { publishedAt: new Date() }
    });
    await prisma.delivery.update({
      where: { id: deliveryId },
      data: {
        status: "PROCESSING",
        lockedAt: new Date(Date.now() - 120_000),
        lockedBy: "crashed_worker_99"
      }
    });

    const reaper = new StaleLeaseReaper(prisma, {
      leaseTimeoutMs: 60_000,
      retryPolicy: FAST_RETRY_POLICY
    });
    const reaped = await reaper.reapOnce();
    expect(reaped).toBe(1);

    // Resume dispatcher so the newly created DELIVERY_RETRY outbox row runs
    dispatcher.start();

    await waitForCondition(async () => {
      const row = await prisma.delivery.findUnique({ where: { id: deliveryId } });
      return row?.status === "DELIVERED";
    });

    const attempts = await prisma.deliveryAttempt.findMany({
      where: { deliveryId },
      orderBy: { attemptNumber: "asc" }
    });
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.outcome).toBe("WORKER_INTERRUPTED");
    expect(attempts[0]!.errorCode).toBe("WORKER_LEASE_EXPIRED");
    expect(attempts[1]!.outcome).toBe("SUCCEEDED");
  });
});
