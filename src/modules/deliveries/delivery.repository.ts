import type {
  Delivery,
  DeliveryAttempt,
  DeliveryStatus,
  PrismaClient
} from "@prisma/client";
import { generateId } from "../../shared/ids.js";

export type ReplayOutcome =
  | { kind: "not_found" }
  | { kind: "endpoint_not_active" }
  | { kind: "not_replayable" }
  | { kind: "replayed"; delivery: ReplayedDeliveryRow };

export interface ReplayedDeliveryRow {
  id: string;
  status: DeliveryStatus;
  generation: number;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: Date | null;
}

export interface DeliveryWithEventType extends Delivery {
  event: {
    eventType: string;
  };
}

export interface DeliveryWithAttempts extends DeliveryWithEventType {
  attempts: DeliveryAttempt[];
}

export class DeliveryRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async listForTenant(
    tenantId: string,
    options: {
      status?: DeliveryStatus;
      endpointId?: string;
      eventId?: string;
      limit: number;
      cursor?: string;
    }
  ): Promise<{
    items: DeliveryWithEventType[];
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    const rows = await this.prisma.delivery.findMany({
      where: {
        tenantId,
        ...(options.status ? { status: options.status } : {}),
        ...(options.endpointId ? { endpointId: options.endpointId } : {}),
        ...(options.eventId ? { eventId: options.eventId } : {}),
        ...(options.cursor ? { id: { lt: options.cursor } } : {})
      },
      include: {
        event: {
          select: { eventType: true }
        }
      },
      orderBy: { id: "desc" },
      take: options.limit + 1
    });

    const hasMore = rows.length > options.limit;
    const items = hasMore ? rows.slice(0, options.limit) : rows;
    const nextCursor = hasMore ? items[items.length - 1]!.id : null;

    return { items, nextCursor, hasMore };
  }

  async findByIdForTenant(
    tenantId: string,
    deliveryId: string
  ): Promise<DeliveryWithAttempts | null> {
    return this.prisma.delivery.findFirst({
      where: { id: deliveryId, tenantId },
      include: {
        event: {
          select: { eventType: true }
        },
        attempts: {
          orderBy: [{ generation: "asc" }, { attemptNumber: "asc" }]
        }
      }
    });
  }

  async replayForTenant(
    tenantId: string,
    deliveryId: string
  ): Promise<ReplayOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.delivery.findFirst({
        where: { id: deliveryId, tenantId },
        select: {
          id: true,
          status: true,
          endpoint: { select: { status: true } }
        }
      });

      if (!existing) {
        return { kind: "not_found" };
      }

      if (existing.endpoint.status !== "ACTIVE") {
        return { kind: "endpoint_not_active" };
      }

      if (
        existing.status !== "DEAD_LETTERED" &&
        existing.status !== "CANCELLED"
      ) {
        return { kind: "not_replayable" };
      }

      const updatedRows = await tx.$queryRaw<ReplayedDeliveryRow[]>`
        UPDATE deliveries
        SET status = 'PENDING',
            generation = generation + 1,
            attempt_count = 0,
            next_attempt_at = NOW(),
            locked_at = NULL,
            locked_by = NULL,
            last_http_status = NULL,
            last_error_code = NULL,
            last_error_message = NULL,
            dead_lettered_at = NULL,
            updated_at = NOW()
        WHERE id = ${deliveryId}
          AND tenant_id = ${tenantId}
          AND status IN ('DEAD_LETTERED', 'CANCELLED')
        RETURNING id, status, generation, attempt_count, max_attempts, next_attempt_at
      `;

      const updated = updatedRows[0];
      if (!updated) {
        return { kind: "not_replayable" };
      }

      await tx.outboxEvent.create({
        data: {
          id: generateId("obx"),
          deliveryId: updated.id,
          type: "DELIVERY_REPLAY",
          generation: updated.generation,
          expectedAttemptCount: 0,
          scheduledFor: updated.next_attempt_at ?? new Date()
        }
      });

      return { kind: "replayed", delivery: updated };
    });
  }
}
