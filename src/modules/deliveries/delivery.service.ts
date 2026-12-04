import type { AttemptOutcome, DeliveryStatus } from "@prisma/client";
import { conflict, notFound } from "../../shared/errors.js";
import type {
  DeliveryRepository,
  DeliveryWithEventType
} from "./delivery.repository.js";
import type { ListDeliveriesQuery } from "./delivery.schema.js";

export interface DeliveryDto {
  id: string;
  eventId: string;
  eventType: string;
  endpointId: string;
  status: DeliveryStatus;
  generation: number;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  deliveredAt: string | null;
  deadLetteredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryAttemptDto {
  id: string;
  generation: number;
  attemptNumber: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  httpStatus: number | null;
  responseBodySnippet: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  outcome: AttemptOutcome;
}

export interface DeliveryDetailDto extends DeliveryDto {
  attempts: DeliveryAttemptDto[];
}

export interface ReplayedDeliveryDto {
  id: string;
  status: DeliveryStatus;
  generation: number;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
}

function toDeliveryDto(row: DeliveryWithEventType): DeliveryDto {
  return {
    id: row.id,
    eventId: row.eventId,
    eventType: row.event.eventType,
    endpointId: row.endpointId,
    status: row.status,
    generation: row.generation,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    nextAttemptAt: row.nextAttemptAt ? row.nextAttemptAt.toISOString() : null,
    lastHttpStatus: row.lastHttpStatus,
    lastErrorCode: row.lastErrorCode,
    lastErrorMessage: row.lastErrorMessage,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    deadLetteredAt: row.deadLetteredAt ? row.deadLetteredAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  };
}

export class DeliveryService {
  constructor(private readonly repository: DeliveryRepository) {}

  async listDeliveries(tenantId: string, query: ListDeliveriesQuery) {
    const result = await this.repository.listForTenant(tenantId, query);
    return {
      data: result.items.map(toDeliveryDto),
      pagination: {
        limit: query.limit,
        hasMore: result.hasMore,
        nextCursor: result.nextCursor
      }
    };
  }

  async getDelivery(
    tenantId: string,
    deliveryId: string
  ): Promise<DeliveryDetailDto> {
    const delivery = await this.repository.findByIdForTenant(
      tenantId,
      deliveryId
    );
    if (!delivery) {
      throw notFound("Delivery");
    }

    return {
      ...toDeliveryDto(delivery),
      attempts: delivery.attempts.map((a) => ({
        id: a.id,
        generation: a.generation,
        attemptNumber: a.attemptNumber,
        startedAt: a.startedAt.toISOString(),
        finishedAt: a.finishedAt.toISOString(),
        durationMs: a.durationMs,
        httpStatus: a.httpStatus,
        responseBodySnippet: a.responseBodySnippet,
        errorCode: a.errorCode,
        errorMessage: a.errorMessage,
        outcome: a.outcome
      }))
    };
  }

  async replayDelivery(
    tenantId: string,
    deliveryId: string
  ): Promise<ReplayedDeliveryDto> {
    const result = await this.repository.replayForTenant(tenantId, deliveryId);

    switch (result.kind) {
      case "not_found":
        throw notFound("Delivery");
      case "endpoint_not_active":
        throw conflict(
          "Cannot replay delivery because target endpoint is not ACTIVE"
        );
      case "not_replayable":
        throw conflict(
          "Only DEAD_LETTERED or CANCELLED deliveries can be replayed"
        );
      case "replayed":
        return {
          id: result.delivery.id,
          status: result.delivery.status,
          generation: result.delivery.generation,
          attemptCount: result.delivery.attempt_count,
          maxAttempts: result.delivery.max_attempts,
          nextAttemptAt: result.delivery.next_attempt_at
            ? result.delivery.next_attempt_at.toISOString()
            : null
        };
    }
  }
}
