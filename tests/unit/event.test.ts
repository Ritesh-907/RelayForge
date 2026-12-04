import { describe, expect, it } from "vitest";
import {
  computePayloadSha256,
  serializeEventPayload
} from "../../src/modules/events/event.canonical.js";
import type { EventRepository } from "../../src/modules/events/event.repository.js";
import { publishEventSchema } from "../../src/modules/events/event.schema.js";
import { EventService } from "../../src/modules/events/event.service.js";

describe("event validation & canonicalization", () => {
  it("accepts valid eventType and object payload", () => {
    const parsed = publishEventSchema.parse({
      eventType: "payment.succeeded",
      payload: { paymentId: "pay_123", amount: 5000 }
    });
    expect(parsed.eventType).toBe("payment.succeeded");
  });

  it("rejects invalid eventType or non-object payloads", () => {
    expect(() =>
      publishEventSchema.parse({
        eventType: "payment succeeded!",
        payload: { ok: true }
      })
    ).toThrow();

    expect(() =>
      publishEventSchema.parse({
        eventType: "payment.succeeded",
        payload: ["not", "an", "object"]
      })
    ).toThrow();
  });

  it("computes key-order-independent SHA-256 while preserving serialized payload bytes", () => {
    const p1 = { b: 2, nested: { y: true, x: 1 }, a: "hello" };
    const p2 = { a: "hello", nested: { x: 1, y: true }, b: 2 };

    expect(computePayloadSha256(p1)).toBe(computePayloadSha256(p2));
    expect(serializeEventPayload(p1)).toBe(JSON.stringify(p1));
  });

  it("rejects empty or conflicting Idempotency-Key header vs body", async () => {
    const fakeRepo = {} as EventRepository;
    const service = new EventService(fakeRepo);

    await expect(
      service.publishEvent(
        "ten_1",
        { eventType: "order.created", payload: { id: 1 } },
        "   "
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      service.publishEvent(
        "ten_1",
        {
          eventType: "order.created",
          payload: { id: 1 },
          idempotencyKey: "key_body"
        },
        "key_header"
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
