import { Queue } from "bullmq";
import type { Redis } from "ioredis";

export const DELIVERY_QUEUE_NAME = "webhook-deliveries";

export interface DeliveryJobData {
  deliveryId: string;
  generation: number;
  expectedAttemptCount: number;
}

/**
 * Builds a deterministic BullMQ job ID (without `:` characters, which BullMQ forbids).
 */
export function buildDeliveryJobId(data: DeliveryJobData): string {
  return `dlv-${data.deliveryId}-g${data.generation}-a${data.expectedAttemptCount}`;
}

/**
 * Builds a deterministic BullMQ job ID keyed on OutboxEvent ID so both
 * outbox crash recovery and rate-limit/circuit-breaker deferrals are safe.
 */
export function buildOutboxJobId(outboxId: string): string {
  return `obx-${outboxId}`;
}

export function createDeliveryQueue(connection: Redis): Queue<DeliveryJobData> {
  return new Queue<DeliveryJobData>(DELIVERY_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 1000 }
    }
  });
}
