import { describe, expect, it } from "vitest";
import { buildDeliveryJobId } from "../../src/queue/queues.js";
import { sanitizeResponseSnippet } from "../../src/services/webhook-sender.js";

describe("webhook sender & queue helpers", () => {
  it("sanitizes control characters and truncates UTF-8 safely within byte limit", () => {
    expect(sanitizeResponseSnippet("ok\x00\x07\nline2", 1024)).toBe("ok\nline2");

    // 4-byte emoji repeated; must never exceed maxBytes or emit replacement char
    const emojis = "🚀".repeat(20);
    const truncated = sanitizeResponseSnippet(emojis, 10);
    expect(truncated).not.toBeNull();
    expect(Buffer.byteLength(truncated!, "utf8")).toBeLessThanOrEqual(10);
    expect(truncated!.includes("\uFFFD")).toBe(false);
  });

  it("builds deterministic BullMQ jobId without colon characters", () => {
    const jobId = buildDeliveryJobId({
      deliveryId: "dlv_01abc",
      generation: 2,
      expectedAttemptCount: 3
    });
    expect(jobId).toBe("dlv-dlv_01abc-g2-a3");
    expect(jobId.includes(":")).toBe(false);
  });
});
