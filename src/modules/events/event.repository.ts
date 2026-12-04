import {
  Prisma,
  type Delivery,
  type Event,
  type PrismaClient
} from "@prisma/client";
import { conflict } from "../../shared/errors.js";
import { generateId } from "../../shared/ids.js";
import { matchesEventSubscription } from "./event.subscription.js";

export interface EventWithDeliveries extends Event {
  deliveries: Array<
    Pick<
      Delivery,
      "id" | "endpointId" | "status" | "generation" | "attemptCount" | "deliveredAt"
    >
  >;
}

export interface CreateEventParams {
  tenantId: string;
  eventType: string;
  payload: Prisma.InputJsonValue;
  serializedPayload: string;
  payloadSha256: string;
  idempotencyKey?: string;
  defaultMaxAttempts: number;
}

export interface CreateEventResult {
  event: EventWithDeliveries;
  deduplicated: boolean;
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}

const deliverySummarySelect = {
  id: true,
  endpointId: true,
  status: true,
  generation: true,
  attemptCount: true,
  deliveredAt: true
} as const;

export class EventRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByIdForTenant(
    tenantId: string,
    eventId: string
  ): Promise<EventWithDeliveries | null> {
    return this.prisma.event.findFirst({
      where: { id: eventId, tenantId },
      include: {
        deliveries: {
          select: deliverySummarySelect,
          orderBy: { id: "asc" }
        }
      }
    });
  }

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<EventWithDeliveries | null> {
    return this.prisma.event.findUnique({
      where: {
        tenantId_idempotencyKey: {
          tenantId,
          idempotencyKey
        }
      },
      include: {
        deliveries: {
          select: deliverySummarySelect,
          orderBy: { id: "asc" }
        }
      }
    });
  }

  async createWithDeliveriesAndOutbox(
    params: CreateEventParams
  ): Promise<CreateEventResult> {
    if (params.idempotencyKey !== undefined) {
      const existing = await this.findByIdempotencyKey(
        params.tenantId,
        params.idempotencyKey
      );
      if (existing) {
        return this.verifyIdempotentMatch(existing, params);
      }
    }

    const eventId = generateId("evt");
    const now = new Date();

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const event = await tx.event.create({
          data: {
            id: eventId,
            tenantId: params.tenantId,
            eventType: params.eventType,
            payload: params.payload,
            serializedPayload: params.serializedPayload,
            payloadSha256: params.payloadSha256,
            idempotencyKey: params.idempotencyKey ?? null,
            createdAt: now
          }
        });

        const activeEndpoints = await tx.endpoint.findMany({
          where: {
            tenantId: params.tenantId,
            status: "ACTIVE"
          },
          select: {
            id: true,
            maxAttempts: true,
            eventTypes: true
          },
          orderBy: { id: "asc" }
        });

        const matchedEndpoints = activeEndpoints.filter((ep) =>
          matchesEventSubscription(ep.eventTypes, params.eventType)
        );

        if (matchedEndpoints.length === 0) {
          return {
            ...event,
            deliveries: []
          };
        }

        const deliveryRows = matchedEndpoints.map((ep) => ({
          id: generateId("dlv"),
          tenantId: params.tenantId,
          eventId: event.id,
          endpointId: ep.id,
          status: "PENDING" as const,
          generation: 1,
          attemptCount: 0,
          maxAttempts: ep.maxAttempts ?? params.defaultMaxAttempts,
          nextAttemptAt: now
        }));

        await tx.delivery.createMany({
          data: deliveryRows
        });

        const outboxRows = deliveryRows.map((dlv) => ({
          id: generateId("obx"),
          deliveryId: dlv.id,
          type: "DELIVERY_INITIAL" as const,
          generation: 1,
          expectedAttemptCount: 0,
          scheduledFor: now
        }));

        await tx.outboxEvent.createMany({
          data: outboxRows
        });

        return {
          ...event,
          deliveries: deliveryRows.map((d) => ({
            id: d.id,
            endpointId: d.endpointId,
            status: d.status,
            generation: d.generation,
            attemptCount: d.attemptCount,
            deliveredAt: null
          }))
        };
      });

      return { event: created, deduplicated: false };
    } catch (err) {
      if (params.idempotencyKey !== undefined && isUniqueConstraintError(err)) {
        const raced = await this.findByIdempotencyKey(
          params.tenantId,
          params.idempotencyKey
        );
        if (raced) {
          return this.verifyIdempotentMatch(raced, params);
        }
      }
      throw err;
    }
  }

  private verifyIdempotentMatch(
    existing: EventWithDeliveries,
    params: CreateEventParams
  ): CreateEventResult {
    if (
      existing.eventType !== params.eventType ||
      existing.payloadSha256 !== params.payloadSha256
    ) {
      throw conflict(
        "Idempotency-Key was already used with a different eventType or payload"
      );
    }
    return { event: existing, deduplicated: true };
  }
}
