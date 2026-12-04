import { describe, expect, it } from "vitest";
import {
  createEndpointSchema,
  listEndpointsQuerySchema,
  updateEndpointSchema
} from "../../src/modules/endpoints/endpoint.schema.js";

describe("endpoint validation schemas", () => {
  it("accepts valid endpoint creation payload", () => {
    const parsed = createEndpointSchema.parse({
      url: "https://example.com/webhooks",
      description: "Orders",
      maxAttempts: 5,
      timeoutMs: 5000
    });
    expect(parsed.maxAttempts).toBe(5);
  });

  it("rejects empty PATCH body", () => {
    expect(() => updateEndpointSchema.parse({})).toThrow();
  });

  it("rejects setting status to ARCHIVED via PATCH", () => {
    expect(() =>
      updateEndpointSchema.parse({ status: "ARCHIVED" })
    ).toThrow();
  });

  it("applies pagination defaults", () => {
    const parsed = listEndpointsQuerySchema.parse({});
    expect(parsed.limit).toBe(20);
  });
});
