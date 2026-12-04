import { describe, expect, it } from "vitest";
import { createEndpointSchema } from "../../src/modules/endpoints/endpoint.schema.js";
import { matchesEventSubscription } from "../../src/modules/events/event.subscription.js";

describe("event subscription matching & stretch endpoint schemas", () => {
  it("matches empty, wildcard, prefix wildcard, and exact event types", () => {
    expect(matchesEventSubscription([], "payment.succeeded")).toBe(true);
    expect(matchesEventSubscription(["*"], "anything.goes")).toBe(true);
    expect(
      matchesEventSubscription(["payment.succeeded", "order.paid"], "order.paid")
    ).toBe(true);
    expect(
      matchesEventSubscription(["payment.succeeded"], "payment.failed")
    ).toBe(false);
    expect(
      matchesEventSubscription(["payment.*"], "payment.succeeded")
    ).toBe(true);
    expect(
      matchesEventSubscription(["payment.*"], "payment_intent.created")
    ).toBe(false);
  });

  it("validates eventTypes, rateLimitPerSec, and autoDisableThreshold", () => {
    const parsed = createEndpointSchema.parse({
      url: "https://example.com/hook",
      eventTypes: ["payment.*", "order.created"],
      rateLimitPerSec: 10,
      autoDisableThreshold: 25
    });
    expect(parsed.eventTypes).toEqual(["payment.*", "order.created"]);
    expect(parsed.rateLimitPerSec).toBe(10);
    expect(parsed.autoDisableThreshold).toBe(25);

    expect(() =>
      createEndpointSchema.parse({
        url: "https://example.com/hook",
        eventTypes: ["invalid event!"]
      })
    ).toThrow();
  });
});
