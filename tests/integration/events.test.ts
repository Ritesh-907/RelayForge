import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/api/app.js";
import { resetEnvCacheForTesting } from "../../src/config/env.js";
import { getPrisma } from "../../src/infrastructure/database/prisma.js";
import { TenantRepository } from "../../src/modules/tenants/tenant.repository.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "./setup.js";

describe("Events API, Fan-out, Outbox Creation & Idempotency", () => {
  let tenantAId = "";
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
    tenantAId = tenantA.tenant.id;
    tenantAKey = tenantA.rawApiKey;
    tenantBKey = tenantB.rawApiKey;
  });

  afterAll(async () => {
    await teardownConnections();
  });

  it("persists event and fans out deliveries + outbox rows only to tenant ACTIVE endpoints", async () => {
    const epActive1 = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/hook-1", maxAttempts: 4 });
    const epActive2 = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/hook-2" });
    const epPaused = await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/hook-paused" });
    await request(app)
      .patch(`/api/v1/endpoints/${epPaused.body.data.id}`)
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ status: "PAUSED" });

    // Tenant B active endpoint must not receive Tenant A events
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantBKey}`)
      .send({ url: "https://example.com/tenant-b" });

    const publishRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({
        eventType: "payment.succeeded",
        payload: { paymentId: "pay_101", amount: 2500 }
      });

    expect(publishRes.status).toBe(202);
    expect(publishRes.body.data.id).toMatch(/^evt_/);
    expect(publishRes.body.data.deliveryCount).toBe(2);
    expect(publishRes.body.data.deliveries).toHaveLength(2);

    const endpointIds = publishRes.body.data.deliveries.map(
      (d: { endpointId: string }) => d.endpointId
    );
    expect(endpointIds).toContain(epActive1.body.data.id);
    expect(endpointIds).toContain(epActive2.body.data.id);
    expect(endpointIds).not.toContain(epPaused.body.data.id);

    const prisma = getPrisma();
    const persistedEvent = await prisma.event.findUniqueOrThrow({
      where: { id: publishRes.body.data.id }
    });
    expect(persistedEvent.serializedPayload).toBe(
      JSON.stringify({ paymentId: "pay_101", amount: 2500 })
    );

    const outboxRows = await prisma.outboxEvent.findMany({
      where: {
        deliveryId: {
          in: publishRes.body.data.deliveries.map((d: { id: string }) => d.id)
        }
      }
    });
    expect(outboxRows).toHaveLength(2);
    for (const row of outboxRows) {
      expect(row.type).toBe("DELIVERY_INITIAL");
      expect(row.generation).toBe(1);
      expect(row.expectedAttemptCount).toBe(0);
      expect(row.publishedAt).toBeNull();
    }

    const customDelivery = await prisma.delivery.findFirstOrThrow({
      where: { eventId: persistedEvent.id, endpointId: epActive1.body.data.id }
    });
    expect(customDelivery.maxAttempts).toBe(4);
    expect(customDelivery.tenantId).toBe(tenantAId);
  });

  it("persists event with 0 deliveries when tenant has no ACTIVE endpoints", async () => {
    const res = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({
        eventType: "customer.created",
        payload: { customerId: "cus_1" }
      });

    expect(res.status).toBe(202);
    expect(res.body.data.deliveryCount).toBe(0);
    expect(res.body.data.deliveries).toEqual([]);
  });

  it("handles Idempotency-Key deduplication, payload mismatch 409, and tenant scoping", async () => {
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/hook" });

    const first = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .set("Idempotency-Key", "idem_order_42")
      .send({
        eventType: "order.paid",
        payload: { orderId: 42, total: 100 }
      });
    expect(first.status).toBe(202);

    // Retry with same key and semantically identical payload (reordered keys)
    const retry = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .set("Idempotency-Key", "idem_order_42")
      .send({
        eventType: "order.paid",
        payload: { total: 100, orderId: 42 }
      });
    expect(retry.status).toBe(200);
    expect(retry.body.data.id).toBe(first.body.data.id);
    expect(retry.body.data.deduplicated).toBe(true);
    expect(retry.body.data.deliveryCount).toBe(1);

    // Reuse same key with different payload -> 409 CONFLICT
    const mismatch = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .set("Idempotency-Key", "idem_order_42")
      .send({
        eventType: "order.paid",
        payload: { orderId: 42, total: 999 }
      });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe("CONFLICT");

    // Different tenant can use the same Idempotency-Key independently
    const tenantBRes = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantBKey}`)
      .set("Idempotency-Key", "idem_order_42")
      .send({
        eventType: "order.paid",
        payload: { orderId: 42, total: 100 }
      });
    expect(tenantBRes.status).toBe(202);
    expect(tenantBRes.body.data.id).not.toBe(first.body.data.id);
  });

  it("handles concurrent duplicate POST /api/v1/events with same Idempotency-Key", async () => {
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/hook" });

    const [res1, res2] = await Promise.all([
      request(app)
        .post("/api/v1/events")
        .set("Authorization", `Bearer ${tenantAKey}`)
        .set("Idempotency-Key", "idem_concurrent_1")
        .send({ eventType: "invoice.sent", payload: { id: "inv_1" } }),
      request(app)
        .post("/api/v1/events")
        .set("Authorization", `Bearer ${tenantAKey}`)
        .set("Idempotency-Key", "idem_concurrent_1")
        .send({ eventType: "invoice.sent", payload: { id: "inv_1" } })
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 202]);
    expect(res1.body.data.id).toBe(res2.body.data.id);

    const prisma = getPrisma();
    const eventCount = await prisma.event.count({
      where: { tenantId: tenantAId, idempotencyKey: "idem_concurrent_1" }
    });
    expect(eventCount).toBe(1);
  });

  it("enforces tenant isolation on GET /api/v1/events/:id", async () => {
    await request(app)
      .post("/api/v1/endpoints")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ url: "https://example.com/hook" });

    const created = await request(app)
      .post("/api/v1/events")
      .set("Authorization", `Bearer ${tenantAKey}`)
      .send({ eventType: "user.invited", payload: { email: "a@example.com" } });

    const eventId = created.body.data.id as string;

    const ownerGet = await request(app)
      .get(`/api/v1/events/${eventId}`)
      .set("Authorization", `Bearer ${tenantAKey}`);
    expect(ownerGet.status).toBe(200);
    expect(ownerGet.body.data.eventType).toBe("user.invited");
    expect(ownerGet.body.data.deliveries).toHaveLength(1);

    const foreignGet = await request(app)
      .get(`/api/v1/events/${eventId}`)
      .set("Authorization", `Bearer ${tenantBKey}`);
    expect(foreignGet.status).toBe(404);
  });

  it("rejects oversized event payloads with 413 PAYLOAD_TOO_LARGE", async () => {
    const prevMax = process.env.MAX_EVENT_PAYLOAD_BYTES;
    process.env.MAX_EVENT_PAYLOAD_BYTES = "1024";
    resetEnvCacheForTesting();
    const smallLimitApp = createApp();

    try {
      const res = await request(smallLimitApp)
        .post("/api/v1/events")
        .set("Authorization", `Bearer ${tenantAKey}`)
        .send({
          eventType: "big.event",
          payload: { blob: "x".repeat(2048) }
        });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe("PAYLOAD_TOO_LARGE");
    } finally {
      if (prevMax === undefined) {
        delete process.env.MAX_EVENT_PAYLOAD_BYTES;
      } else {
        process.env.MAX_EVENT_PAYLOAD_BYTES = prevMax;
      }
      resetEnvCacheForTesting();
    }
  });
});
