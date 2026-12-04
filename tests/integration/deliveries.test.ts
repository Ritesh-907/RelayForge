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
import { verifyRelayForgeSignature } from "../../src/services/signature.js";
import { DeliveryWorker } from "../../src/workers/delivery.worker.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "./setup.js";

interface ReceivedWebhook {
  headers: http.IncomingHttpHeaders;
  rawBody: string;
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Phase 3: Outbox Dispatch, Worker Delivery, Signing & Deliveries API", () => {
  let app: ReturnType<typeof createApp>;
  let tenantAKey = "";
  let tenantBKey = "";
  let server: http.Server;
  let receiverUrl = "";
  let received: ReceivedWebhook[] = [];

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

    queueRedis = createRedisConnection("test-queue");
    workerRedis = createRedisConnection("test-worker");
    queue = createDeliveryQueue(queueRedis);

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          headers: req.headers,
          rawBody: Buffer.concat(chunks).toString("utf8")
        });
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ received: true }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    receiverUrl = `http://127.0.0.1:${addr.port}/webhook`;
  });

  beforeEach(async () => {
    received = [];
    await resetDatabase();
    await queue.obliterate({ force: true });

    const tenantRepo = new TenantRepository(getPrisma());
    const tA = await tenantRepo.createTenantWithApiKey("Tenant A");
    const tB = await tenantRepo.createTenantWithApiKey("Tenant B");
    tenantAKey = tA.rawApiKey;
    tenantBKey = tB.rawApiKey;

    dispatcher = new OutboxDispatcher(getPrisma(), queue, {
      pollIntervalMs: 50,
      batchSize: 50
    });
    worker = new DeliveryWorker(getPrisma(), workerRedis, { concurrency: 5 });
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

  it("dispatches outbox, delivers signed webhook, records attempt, and enforces tenant isolation on deliveries API", async () => {
    const epRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl });
    expect(epRes.status).toBe(201);
    const endpointId = epRes.body.data.id as string;
    const secret = epRes.body.data.secret as string;

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({
        eventType: "payment.succeeded",
        payload: { paymentId: "pay_phase3", amount: 1500 }
      });
    expect(evtRes.status).toBe(202);
    const eventId = evtRes.body.data.id as string;
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    const dispatchedCount = await dispatcher.dispatchOnce();
    expect(dispatchedCount).toBe(1);

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DELIVERED";
    });

    expect(received).toHaveLength(1);
    const hook = received[0]!;
    expect(hook.headers["x-relayforge-event-id"]).toBe(eventId);
    expect(hook.headers["x-relayforge-delivery-id"]).toBe(deliveryId);
    expect(hook.headers["x-relayforge-attempt"]).toBe("1");
    expect(
      verifyRelayForgeSignature({
        rawBody: hook.rawBody,
        timestampHeader: String(hook.headers["x-relayforge-timestamp"]),
        signatureHeader: String(hook.headers["x-relayforge-signature"]),
        secret
      })
    ).toBe(true);

    const outboxRow = await getPrisma().outboxEvent.findFirstOrThrow({
      where: { deliveryId }
    });
    expect(outboxRow.publishedAt).not.toBeNull();

    // Deliveries list + detail API
    const listRes = await request(app)
      .get(`/api/v1/deliveries?status=DELIVERED&endpointId=${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0].id).toBe(deliveryId);
    expect(listRes.body.data[0].eventType).toBe("payment.succeeded");

    const detailRes = await request(app)
      .get(`/api/v1/deliveries/${deliveryId}`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.status).toBe("DELIVERED");
    expect(detailRes.body.data.attempts).toHaveLength(1);
    expect(detailRes.body.data.attempts[0]).toMatchObject({
      generation: 1,
      attemptNumber: 1,
      httpStatus: 200,
      outcome: "SUCCEEDED",
      responseBodySnippet: '{"received":true}'
    });

    // Cross-tenant isolation
    const foreignList = await request(app)
      .get("/api/v1/deliveries")
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(foreignList.status).toBe(200);
    expect(foreignList.body.data).toHaveLength(0);

    const foreignDetail = await request(app)
      .get(`/api/v1/deliveries/${deliveryId}`)
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(foreignDetail.status).toBe(404);
  });

  it("treats duplicate BullMQ jobs for the same delivery attempt as a safe no-op", async () => {
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl });

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "order.created", payload: { orderId: "ord_1" } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    // Enqueue two jobs with distinct BullMQ jobIds targeting the exact same attempt
    await queue.addBulk([
      {
        name: "DUP_TEST_1",
        data: { deliveryId, generation: 1, expectedAttemptCount: 0 },
        opts: { jobId: `dup-1-${deliveryId}` }
      },
      {
        name: "DUP_TEST_2",
        data: { deliveryId, generation: 1, expectedAttemptCount: 0 },
        opts: { jobId: `dup-2-${deliveryId}` }
      }
    ]);

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "DELIVERED";
    });

    // Allow second job a moment to complete its no-op check
    await new Promise((r) => setTimeout(r, 150));

    expect(received).toHaveLength(1);
    const attemptCount = await getPrisma().deliveryAttempt.count({
      where: { deliveryId }
    });
    expect(attemptCount).toBe(1);
  });

  it("cancels delivery without sending HTTP when endpoint is paused before worker claims", async () => {
    const epRes = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: receiverUrl });
    const endpointId = epRes.body.data.id as string;

    const evtRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "order.paused", payload: { id: 1 } });
    const deliveryId = evtRes.body.data.deliveries[0].id as string;

    await request(app)
      .patch(`/api/v1/endpoints/${endpointId}`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ status: "PAUSED" });

    await dispatcher.dispatchOnce();

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({
        where: { id: deliveryId }
      });
      return row?.status === "CANCELLED";
    });

    expect(received).toHaveLength(0);
  });
});
