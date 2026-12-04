import type { PrismaClient } from "@prisma/client";
import { getEnv } from "../config/env.js";
import { getLogger } from "../infrastructure/logging/logger.js";
import type { RetryPolicyConfig } from "../services/retry-policy.js";
import { recordAttemptAndTransition } from "./delivery-transition.js";

interface StaleProcessingRow {
  id: string;
  tenant_id: string;
  generation: number;
  attempt_count: number;
  max_attempts: number;
  locked_at: Date | null;
}

export interface StaleLeaseReaperOptions {
  intervalMs?: number;
  leaseTimeoutMs?: number;
  batchSize?: number;
  retryPolicy?: RetryPolicyConfig;
}

export class StaleLeaseReaper {
  private readonly intervalMs: number;
  private readonly leaseTimeoutMs: number;
  private readonly batchSize: number;
  private readonly retryPolicyOverride?: RetryPolicyConfig;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    options: StaleLeaseReaperOptions = {}
  ) {
    const env = getEnv();
    this.intervalMs = options.intervalMs ?? env.LEASE_REAPER_INTERVAL_MS;
    this.leaseTimeoutMs =
      options.leaseTimeoutMs ?? env.DEFAULT_TIMEOUT_MS + env.LEASE_GRACE_MS;
    this.batchSize = options.batchSize ?? 50;
    this.retryPolicyOverride = options.retryPolicy;
  }

  private resolveRetryPolicy(): RetryPolicyConfig {
    if (this.retryPolicyOverride) {
      return this.retryPolicyOverride;
    }
    const env = getEnv();
    return {
      baseDelayMs: env.RETRY_BASE_DELAY_MS,
      multiplier: env.RETRY_MULTIPLIER,
      maxDelayMs: env.RETRY_MAX_DELAY_MS,
      jitterMaxMs: env.RETRY_JITTER_MAX_MS,
      maxRetryAfterMs: env.MAX_RETRY_AFTER_MS
    };
  }

  /**
   * Finds deliveries stuck in `PROCESSING` beyond `leaseTimeoutMs`, records a
   * `WORKER_INTERRUPTED` attempt, and transitions them to `RETRYING` or
   * `DEAD_LETTERED`.
   */
  async reapOnce(): Promise<number> {
    const cutoff = new Date(Date.now() - this.leaseTimeoutMs);
    const staleRows = await this.prisma.$queryRaw<StaleProcessingRow[]>`
      SELECT id, tenant_id, generation, attempt_count, max_attempts, locked_at
      FROM deliveries
      WHERE status = 'PROCESSING'
        AND locked_at IS NOT NULL
        AND locked_at < ${cutoff}
      ORDER BY locked_at ASC
      LIMIT ${this.batchSize}
    `;

    let reaped = 0;
    const policy = this.resolveRetryPolicy();

    for (const row of staleRows) {
      // Re-claim atomically so multiple reapers cannot double-reap the same stuck row
      const claimed = await this.prisma.$queryRaw<StaleProcessingRow[]>`
        UPDATE deliveries
        SET locked_at = NOW(),
            locked_by = 'lease-reaper',
            updated_at = NOW()
        WHERE id = ${row.id}
          AND status = 'PROCESSING'
          AND generation = ${row.generation}
          AND attempt_count = ${row.attempt_count}
          AND locked_at < ${cutoff}
        RETURNING id, tenant_id, generation, attempt_count, max_attempts, locked_at
      `;

      const target = claimed[0];
      if (!target) continue;

      const finishedAt = new Date();
      const startedAt = row.locked_at ?? finishedAt;
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

      await recordAttemptAndTransition({
        prisma: this.prisma,
        delivery: {
          id: target.id,
          tenantId: target.tenant_id,
          generation: target.generation,
          attemptCount: target.attempt_count,
          maxAttempts: target.max_attempts
        },
        attempt: {
          startedAt,
          finishedAt,
          durationMs,
          httpStatus: null,
          responseBodySnippet: null,
          errorCode: "WORKER_LEASE_EXPIRED",
          errorMessage: "Worker lease expired before attempt completion",
          outcome: "WORKER_INTERRUPTED"
        },
        retryable: true,
        retryPolicy: policy
      });

      reaped += 1;
    }

    if (reaped > 0) {
      getLogger().warn({ reaped }, "Reaped stale PROCESSING deliveries");
    }

    return reaped;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext(this.intervalMs);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.reapOnce()
        .then(() => undefined)
        .catch((err) => {
          getLogger().error({ err }, "Stale lease reaper sweep failed");
        })
        .finally(() => {
          this.inFlight = null;
          this.scheduleNext(this.intervalMs);
        });
    }, delayMs);
    this.timer.unref();
  }
}
