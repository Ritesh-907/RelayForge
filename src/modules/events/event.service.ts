import type { DeliveryStatus, Prisma } from "@prisma/client";
import { getEnv } from "../../config/env.js";
import { notFound, validationError } from "../../shared/errors.js";
import {
  computePayloadSha256,
  serializeEventPayload
} from "./event.canonical.js";
import type {
  EventRepository,
  EventWithDeliveries
} from "./event.repository.js";
import type { PublishEventInput } from "./event.schema.js";

export interface PublishedEventResponseDto {
  id: string;
  eventType: string;
  idempotencyKey: string | null;
  deliveryCount: number;
  deliveries: Array<{
    id: string;
    endpointId: string;
    status: DeliveryStatus;
  }>;
  deduplicated?: boolean;
  createdAt: string;
}

export interface EventDetailResponseDto {
  id: string;
  eventType: string;
  idempotencyKey: string | null;
  payload: unknown;
  createdAt: string;
  deliveries: Array<{
    id: string;
    endpointId: string;
    status: DeliveryStatus;
    generation: number;
    attemptCount: number;
    deliveredAt: string | null;
  }>;
}

function toPublishedDto(
  event: EventWithDeliveries,
  deduplicated: boolean
): PublishedEventResponseDto {
  return {
    id: event.id,
    eventType: event.eventType,
    idempotencyKey: event.idempotencyKey,
    deliveryCount: event.deliveries.length,
    deliveries: event.deliveries.map((d) => ({
      id: d.id,
      endpointId: d.endpointId,
      status: d.status
    })),
    ...(deduplicated ? { deduplicated: true } : {}),
    createdAt: event.createdAt.toISOString()
  };
}

export class EventService {
  constructor(private readonly repository: EventRepository) {}

  async publishEvent(
    tenantId: string,
    input: PublishEventInput,
    headerIdempotencyKey?: string
  ): Promise<{ data: PublishedEventResponseDto; statusCode: 200 | 202 }> {
    const trimmedHeaderKey = headerIdempotencyKey?.trim();
    if (headerIdempotencyKey !== undefined && !trimmedHeaderKey) {
      throw validationError("Idempotency-Key header cannot be empty", [
        { path: "Idempotency-Key", message: "Provide a non-empty key" }
      ]);
    }

    if (
      trimmedHeaderKey &&
      input.idempotencyKey &&
      trimmedHeaderKey !== input.idempotencyKey
    ) {
      throw validationError(
        "Idempotency-Key header does not match body idempotencyKey",
        [
          {
            path: "idempotencyKey",
            message: "Conflicting idempotency keys in header and body"
          }
        ]
      );
    }

    const effectiveKey = trimmedHeaderKey ?? input.idempotencyKey;
    const serializedPayload = serializeEventPayload(input.payload);
    const payloadSha256 = computePayloadSha256(input.payload);
    const env = getEnv();

    const result = await this.repository.createWithDeliveriesAndOutbox({
      tenantId,
      eventType: input.eventType,
      payload: input.payload as Prisma.InputJsonValue,
      serializedPayload,
      payloadSha256,
      idempotencyKey: effectiveKey,
      defaultMaxAttempts: env.DEFAULT_MAX_ATTEMPTS
    });

    return {
      data: toPublishedDto(result.event, result.deduplicated),
      statusCode: result.deduplicated ? 200 : 202
    };
  }

  async getEvent(
    tenantId: string,
    eventId: string
  ): Promise<EventDetailResponseDto> {
    const event = await this.repository.findByIdForTenant(tenantId, eventId);
    if (!event) {
      throw notFound("Event");
    }

    return {
      id: event.id,
      eventType: event.eventType,
      idempotencyKey: event.idempotencyKey,
      payload: event.payload,
      createdAt: event.createdAt.toISOString(),
      deliveries: event.deliveries.map((d) => ({
        id: d.id,
        endpointId: d.endpointId,
        status: d.status,
        generation: d.generation,
        attemptCount: d.attemptCount,
        deliveredAt: d.deliveredAt ? d.deliveredAt.toISOString() : null
      }))
    };
  }
}
