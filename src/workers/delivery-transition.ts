import type { AttemptOutcome, PrismaClient } from "@prisma/client";
import {
  computeRetryDelayMs,
  type RetryPolicyConfig
} from "../services/retry-policy.js";
import { generateId } from "../shared/ids.js";

export interface RecordAttemptTransitionParams {
  prisma: PrismaClient;
  delivery: {
    id: string;
    tenantId: string;
    generation: number;
    attemptCount: number;
    maxAttempts: number;
  };
  attempt: {
    startedAt: Date;
    finishedAt: Date;
    durationMs: number;
    httpStatus: number | null;
    responseBodySnippet: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    outcome: AttemptOutcome;
  };
  retryable: boolean;
  retryPolicy: RetryPolicyConfig;
  retryAfterHeader?: string | null;
}

export interface TransitionResult {
  newStatus: "DELIVERED" | "RETRYING" | "DEAD_LETTERED";
  attemptNumber: number;
  nextAttemptAt: Date | null;
}

/**
 * Atomically records a DeliveryAttempt and transitions the Delivery to
 * DELIVERED, RETRYING (with a delayed OutboxEvent), or DEAD_LETTERED.
 */
export async function recordAttemptAndTransition(
  params: RecordAttemptTransitionParams
): Promise<TransitionResult> {
  const { prisma, delivery, attempt, retryable, retryPolicy, retryAfterHeader } =
    params;

  const attemptNumber = delivery.attemptCount + 1;
  const succeeded = attempt.outcome === "SUCCEEDED";
  const shouldRetry =
    !succeeded && retryable && attemptNumber < delivery.maxAttempts;

  const nextAttemptAt = shouldRetry
    ? new Date(
        attempt.finishedAt.getTime() +
          computeRetryDelayMs({
            attemptNumber,
            policy: retryPolicy,
            retryAfterHeader,
            nowMs: attempt.finishedAt.getTime()
          })
      )
    : null;

  await prisma.$transaction(async (tx) => {
    await tx.deliveryAttempt.create({
      data: {
        id: generateId("att"),
        tenantId: delivery.tenantId,
        deliveryId: delivery.id,
        generation: delivery.generation,
        attemptNumber,
        startedAt: attempt.startedAt,
        finishedAt: attempt.finishedAt,
        durationMs: attempt.durationMs,
        httpStatus: attempt.httpStatus,
        responseBodySnippet: attempt.responseBodySnippet,
        errorCode: attempt.errorCode,
        errorMessage: attempt.errorMessage,
        outcome: attempt.outcome
      }
    });

    if (succeeded) {
      await tx.delivery.update({
        where: { id: delivery.id },
        data: {
          status: "DELIVERED",
          attemptCount: attemptNumber,
          lastHttpStatus: attempt.httpStatus,
          lastErrorCode: null,
          lastErrorMessage: null,
          nextAttemptAt: null,
          lockedAt: null,
          lockedBy: null,
          deliveredAt: attempt.finishedAt
        }
      });
      return;
    }

    if (shouldRetry && nextAttemptAt) {
      await tx.delivery.update({
        where: { id: delivery.id },
        data: {
          status: "RETRYING",
          attemptCount: attemptNumber,
          lastHttpStatus: attempt.httpStatus,
          lastErrorCode: attempt.errorCode,
          lastErrorMessage: attempt.errorMessage,
          nextAttemptAt,
          lockedAt: null,
          lockedBy: null
        }
      });

      await tx.outboxEvent.create({
        data: {
          id: generateId("obx"),
          deliveryId: delivery.id,
          type: "DELIVERY_RETRY",
          generation: delivery.generation,
          expectedAttemptCount: attemptNumber,
          scheduledFor: nextAttemptAt
        }
      });
      return;
    }

    await tx.delivery.update({
      where: { id: delivery.id },
      data: {
        status: "DEAD_LETTERED",
        attemptCount: attemptNumber,
        lastHttpStatus: attempt.httpStatus,
        lastErrorCode: attempt.errorCode,
        lastErrorMessage: attempt.errorMessage,
        nextAttemptAt: null,
        lockedAt: null,
        lockedBy: null,
        deadLetteredAt: attempt.finishedAt
      }
    });
  });

  return {
    newStatus: succeeded ? "DELIVERED" : shouldRetry ? "RETRYING" : "DEAD_LETTERED",
    attemptNumber,
    nextAttemptAt
  };
}

/**
 * Releases a claimed `PROCESSING` delivery back to `RETRYING` without consuming
 * an attempt count (used when deferred by per-endpoint rate limiting or an
 * open circuit breaker).
 */
export async function deferDeliveryWithoutAttempt(params: {
  prisma: PrismaClient;
  delivery: {
    id: string;
    generation: number;
    attemptCount: number;
  };
  deferUntil: Date;
  reasonCode: string;
  reasonMessage: string;
}): Promise<void> {
  const { prisma, delivery, deferUntil, reasonCode, reasonMessage } = params;

  await prisma.$transaction(async (tx) => {
    await tx.delivery.update({
      where: { id: delivery.id },
      data: {
        status: "RETRYING",
        nextAttemptAt: deferUntil,
        lastErrorCode: reasonCode,
        lastErrorMessage: reasonMessage,
        lockedAt: null,
        lockedBy: null
      }
    });

    await tx.outboxEvent.create({
      data: {
        id: generateId("obx"),
        deliveryId: delivery.id,
        type: "DELIVERY_RETRY",
        generation: delivery.generation,
        expectedAttemptCount: delivery.attemptCount,
        scheduledFor: deferUntil
      }
    });
  });
}
