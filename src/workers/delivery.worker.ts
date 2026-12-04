import type { PrismaClient } from "@prisma/client";
import { Worker, type Job } from "bullmq";
import type { Redis } from "ioredis";
import { getEnv } from "../config/env.js";
import { getLogger } from "../infrastructure/logging/logger.js";
import { DELIVERY_QUEUE_NAME, type DeliveryJobData } from "../queue/queues.js";
import {
  evaluateCircuitOnClaim,
  recordEndpointDeliveryFailure,
  recordEndpointDeliverySuccess
} from "../services/circuit-breaker.js";
import { EndpointRateLimiter } from "../services/endpoint-rate-limiter.js";
import {
  classifyDeliveryResult,
  type RetryPolicyConfig
} from "../services/retry-policy.js";
import { decryptSecret } from "../services/signature.js";
import { WebhookSender } from "../services/webhook-sender.js";
import { generateId } from "../shared/ids.js";
import {
  deferDeliveryWithoutAttempt,
  recordAttemptAndTransition
} from "./delivery-transition.js";

interface ClaimedDeliveryRow {
  id: string;
  tenant_id: string;
  event_id: string;
  endpoint_id: string;
  generation: number;
  attempt_count: number;
  max_attempts: number;
}

export interface DeliveryWorkerOptions {
  workerId?: string;
  concurrency?: number;
  sender?: WebhookSender;
  retryPolicy?: RetryPolicyConfig;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
}

export class DeliveryWorker {
  private readonly workerId: string;
  private readonly sender: WebhookSender;
  private readonly rateLimiter: EndpointRateLimiter;
  private readonly retryPolicyOverride?: RetryPolicyConfig;
  private readonly circuitFailureThresholdOverride?: number;
  private readonly circuitCooldownMsOverride?: number;
  private readonly worker: Worker<DeliveryJobData>;

  constructor(
    private readonly prisma: PrismaClient,
    connection: Redis,
    options: DeliveryWorkerOptions = {}
  ) {
    const env = getEnv();
    this.workerId =
      options.workerId ??
      `worker_${process.pid}_${generateId("req").slice(4, 12)}`;
    this.sender = options.sender ?? new WebhookSender();
    this.rateLimiter = new EndpointRateLimiter(connection);
    this.retryPolicyOverride = options.retryPolicy;
    this.circuitFailureThresholdOverride = options.circuitFailureThreshold;
    this.circuitCooldownMsOverride = options.circuitCooldownMs;

    this.worker = new Worker<DeliveryJobData>(
      DELIVERY_QUEUE_NAME,
      (job) => this.processJob(job),
      {
        connection,
        concurrency: options.concurrency ?? env.WORKER_CONCURRENCY,
        lockDuration: env.WORKER_LOCK_DURATION_MS,
        stalledInterval: env.WORKER_STALLED_INTERVAL_MS
      }
    );

    this.worker.on("failed", (job, err) => {
      getLogger().error(
        { err, jobId: job?.id, deliveryId: job?.data?.deliveryId },
        "BullMQ delivery job threw unexpected error"
      );
    });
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

  async processJob(job: Job<DeliveryJobData>): Promise<void> {
    const logger = getLogger();
    const { deliveryId, generation, expectedAttemptCount } = job.data;

    // 1. Atomic compare-and-swap claim in PostgreSQL
    const claimedRows = await this.prisma.$queryRaw<ClaimedDeliveryRow[]>`
      UPDATE deliveries
      SET status = 'PROCESSING',
          locked_at = NOW(),
          locked_by = ${this.workerId},
          updated_at = NOW()
      WHERE id = ${deliveryId}
        AND generation = ${generation}
        AND attempt_count = ${expectedAttemptCount}
        AND status IN ('PENDING', 'RETRYING')
      RETURNING id, tenant_id, event_id, endpoint_id, generation, attempt_count, max_attempts
    `;

    const claimed = claimedRows[0];
    if (!claimed) {
      logger.debug(
        { deliveryId, generation, expectedAttemptCount, jobId: job.id },
        "Delivery already claimed, completed, or stale; skipping duplicate job"
      );
      return;
    }

    const env = getEnv();
    const now = new Date();

    const [event, endpoint, activeSecrets] = await Promise.all([
      this.prisma.event.findUnique({
        where: { id: claimed.event_id },
        select: { id: true, serializedPayload: true }
      }),
      this.prisma.endpoint.findUnique({
        where: { id: claimed.endpoint_id },
        select: {
          id: true,
          url: true,
          status: true,
          timeoutMs: true,
          rateLimitPerSec: true,
          autoDisableThreshold: true,
          circuitState: true,
          circuitOpenUntil: true
        }
      }),
      this.prisma.endpointSecret.findMany({
        where: {
          endpointId: claimed.endpoint_id,
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
        },
        orderBy: [{ isPrimary: "desc" }, { version: "desc" }],
        select: { encryptedSecret: true }
      })
    ]);

    if (!event || !endpoint || endpoint.status !== "ACTIVE") {
      await this.prisma.delivery.update({
        where: { id: claimed.id },
        data: {
          status: "CANCELLED",
          nextAttemptAt: null,
          lockedAt: null,
          lockedBy: null
        }
      });
      logger.info(
        { deliveryId: claimed.id, endpointStatus: endpoint?.status },
        "Cancelled delivery because endpoint is not active"
      );
      return;
    }

    if (activeSecrets.length === 0) {
      throw new Error(`Endpoint ${endpoint.id} has no active signing secrets`);
    }

    // 2. Circuit breaker check (defers without consuming attemptCount if OPEN)
    const circuitDecision = await evaluateCircuitOnClaim(
      this.prisma,
      endpoint,
      now
    );
    if (circuitDecision.action === "defer") {
      await deferDeliveryWithoutAttempt({
        prisma: this.prisma,
        delivery: {
          id: claimed.id,
          generation: claimed.generation,
          attemptCount: claimed.attempt_count
        },
        deferUntil: circuitDecision.deferUntil,
        reasonCode: "CIRCUIT_OPEN",
        reasonMessage: "Endpoint circuit breaker is OPEN; delivery deferred"
      });
      logger.info(
        {
          deliveryId: claimed.id,
          endpointId: endpoint.id,
          deferUntil: circuitDecision.deferUntil.toISOString()
        },
        "Deferred delivery due to open circuit breaker"
      );
      return;
    }

    // 3. Per-endpoint outbound rate limit check (defers without consuming attemptCount)
    const rateCheck = await this.rateLimiter.checkAndConsume(
      endpoint.id,
      endpoint.rateLimitPerSec
    );
    if (!rateCheck.allowed) {
      const deferUntil = new Date(Date.now() + rateCheck.delayMs);
      await deferDeliveryWithoutAttempt({
        prisma: this.prisma,
        delivery: {
          id: claimed.id,
          generation: claimed.generation,
          attemptCount: claimed.attempt_count
        },
        deferUntil,
        reasonCode: "ENDPOINT_RATE_LIMITED",
        reasonMessage: "Endpoint outbound rate limit exceeded; delivery deferred"
      });
      logger.info(
        {
          deliveryId: claimed.id,
          endpointId: endpoint.id,
          delayMs: rateCheck.delayMs
        },
        "Deferred delivery due to per-endpoint rate limit"
      );
      return;
    }

    const plaintextSecrets = activeSecrets.map((s) =>
      decryptSecret(s.encryptedSecret, env.ENCRYPTION_KEY)
    );

    const attemptNumber = claimed.attempt_count + 1;
    const timeoutMs = endpoint.timeoutMs ?? env.DEFAULT_TIMEOUT_MS;

    const result = await this.sender.send({
      url: endpoint.url,
      eventId: event.id,
      deliveryId: claimed.id,
      attemptNumber,
      rawBody: event.serializedPayload,
      secrets: plaintextSecrets,
      timeoutMs,
      allowPrivateTargets: env.ALLOW_PRIVATE_WEBHOOK_TARGETS
    });

    const classification = classifyDeliveryResult(result);

    if (result.ok) {
      await recordEndpointDeliverySuccess(this.prisma, endpoint.id);
    } else if (classification.outcome !== "SECURITY_BLOCKED") {
      const failureResult = await recordEndpointDeliveryFailure(
        this.prisma,
        endpoint.id,
        {
          failureThreshold:
            this.circuitFailureThresholdOverride ??
            env.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
          cooldownMs:
            this.circuitCooldownMsOverride ?? env.CIRCUIT_BREAKER_COOLDOWN_MS,
          autoDisableThreshold: endpoint.autoDisableThreshold,
          now: result.finishedAt
        }
      );
      if (failureResult?.autoDisabled) {
        logger.warn(
          {
            endpointId: endpoint.id,
            consecutiveFailures: failureResult.consecutiveFailures
          },
          "Endpoint automatically disabled after reaching failure threshold"
        );
      }
    }
    const transition = await recordAttemptAndTransition({
      prisma: this.prisma,
      delivery: {
        id: claimed.id,
        tenantId: claimed.tenant_id,
        generation: claimed.generation,
        attemptCount: claimed.attempt_count,
        maxAttempts: claimed.max_attempts
      },
      attempt: {
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        durationMs: result.durationMs,
        httpStatus: result.httpStatus,
        responseBodySnippet: result.responseBodySnippet,
        errorCode: result.errorCode,
        errorMessage: result.errorMessage,
        outcome: classification.outcome
      },
      retryable: classification.retryable,
      retryPolicy: this.resolveRetryPolicy(),
      retryAfterHeader: result.retryAfterHeader
    });

    logger.info(
      {
        tenantId: claimed.tenant_id,
        eventId: claimed.event_id,
        deliveryId: claimed.id,
        generation: claimed.generation,
        attemptNumber: transition.attemptNumber,
        httpStatus: result.httpStatus,
        durationMs: result.durationMs,
        newStatus: transition.newStatus,
        nextAttemptAt: transition.nextAttemptAt?.toISOString() ?? null
      },
      "Processed webhook delivery attempt"
    );
  }

  async close(): Promise<void> {
    await this.worker.close();
    await this.sender.close();
  }
}
