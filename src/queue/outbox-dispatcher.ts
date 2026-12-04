import type { OutboxEventType, PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import { getLogger } from "../infrastructure/logging/logger.js";
import { buildOutboxJobId, type DeliveryJobData } from "./queues.js";

interface LockedOutboxRow {
  id: string;
  delivery_id: string;
  type: OutboxEventType;
  generation: number;
  expected_attempt_count: number;
  scheduled_for: Date;
}

export interface OutboxDispatcherOptions {
  pollIntervalMs?: number;
  batchSize?: number;
  maxBackoffMs?: number;
}

export class OutboxDispatcher {
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly maxBackoffMs: number;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlightDispatch: Promise<void> | null = null;
  private consecutiveFailures = 0;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly queue: Queue<DeliveryJobData>,
    options: OutboxDispatcherOptions = {}
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.batchSize = options.batchSize ?? 50;
    this.maxBackoffMs = options.maxBackoffMs ?? 5000;
  }

  /**
   * Claims a batch of unpublished outbox rows using `FOR UPDATE SKIP LOCKED`,
   * enqueues deterministic BullMQ jobs, and marks rows published atomically.
   */
  async dispatchOnce(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedOutboxRow[]>`
        SELECT id, delivery_id, type, generation, expected_attempt_count, scheduled_for
        FROM outbox_events
        WHERE published_at IS NULL
        ORDER BY created_at ASC
        LIMIT ${this.batchSize}
        FOR UPDATE SKIP LOCKED
      `;

      if (rows.length === 0) {
        return 0;
      }

      const nowMs = Date.now();
      const jobs = rows.map((row) => ({
        name: row.type,
        data: {
          deliveryId: row.delivery_id,
          generation: row.generation,
          expectedAttemptCount: row.expected_attempt_count
        },
        opts: {
          jobId: buildOutboxJobId(row.id),
          delay: Math.max(0, row.scheduled_for.getTime() - nowMs),
          attempts: 1
        }
      }));

      await this.queue.addBulk(jobs);

      await tx.outboxEvent.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { publishedAt: new Date() }
      });

      return rows.length;
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightDispatch) {
      await this.inFlightDispatch;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.inFlightDispatch = this.tick().finally(() => {
        this.inFlightDispatch = null;
      });
    }, delayMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    const logger = getLogger();

    try {
      const dispatched = await this.dispatchOnce();
      this.consecutiveFailures = 0;

      // Immediately drain next batch if full batch was processed
      const nextDelay = dispatched >= this.batchSize ? 0 : this.pollIntervalMs;
      this.scheduleNext(nextDelay);
    } catch (err) {
      this.consecutiveFailures += 1;
      const backoff = Math.min(
        this.pollIntervalMs * Math.pow(2, this.consecutiveFailures - 1),
        this.maxBackoffMs
      );
      logger.warn(
        { err, consecutiveFailures: this.consecutiveFailures, retryInMs: backoff },
        "Outbox dispatch failed; backing off"
      );
      this.scheduleNext(backoff);
    }
  }
}
