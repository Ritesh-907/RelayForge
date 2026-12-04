import type { Endpoint, EndpointStatus, PrismaClient } from "@prisma/client";
import { generateId } from "../../shared/ids.js";

export interface EndpointWithPrimaryVersion extends Endpoint {
  activeSecretVersion: number;
}

export interface CreateEndpointRecordParams {
  tenantId: string;
  url: string;
  description?: string;
  eventTypes?: string[];
  maxAttempts?: number;
  timeoutMs?: number;
  rateLimitPerSec?: number;
  autoDisableThreshold?: number;
  encryptedSecret: string;
}

export interface UpdateEndpointRecordParams {
  url?: string;
  description?: string | null;
  status?: EndpointStatus;
  eventTypes?: string[];
  maxAttempts?: number | null;
  timeoutMs?: number | null;
  rateLimitPerSec?: number | null;
  autoDisableThreshold?: number | null;
}

export interface ArchiveEndpointResult {
  endpoint: Endpoint;
  cancelledDeliveries: number;
}

export type RotateSecretOutcome =
  | { kind: "not_found" }
  | { kind: "archived" }
  | {
      kind: "rotated";
      endpointId: string;
      secretVersion: number;
      previousSecretExpiresAt: Date;
    };

function mapEndpointWithVersion(
  row: Endpoint & { secrets: Array<{ version: number }> }
): EndpointWithPrimaryVersion {
  const { secrets, ...endpoint } = row;
  return {
    ...endpoint,
    activeSecretVersion: secrets[0]?.version ?? 1
  };
}

export class EndpointRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(
    params: CreateEndpointRecordParams
  ): Promise<EndpointWithPrimaryVersion> {
    const endpointId = generateId("end");
    const secretId = generateId("sec");

    const created = await this.prisma.$transaction(async (tx) => {
      const endpoint = await tx.endpoint.create({
        data: {
          id: endpointId,
          tenantId: params.tenantId,
          url: params.url,
          description: params.description ?? null,
          status: "ACTIVE",
          eventTypes: params.eventTypes ?? [],
          maxAttempts: params.maxAttempts ?? null,
          timeoutMs: params.timeoutMs ?? null,
          rateLimitPerSec: params.rateLimitPerSec ?? null,
          autoDisableThreshold: params.autoDisableThreshold ?? null
        }
      });

      await tx.endpointSecret.create({
        data: {
          id: secretId,
          endpointId,
          encryptedSecret: params.encryptedSecret,
          version: 1,
          isPrimary: true
        }
      });

      return endpoint;
    });

    return {
      ...created,
      activeSecretVersion: 1
    };
  }

  async findByIdForTenant(
    tenantId: string,
    endpointId: string
  ): Promise<EndpointWithPrimaryVersion | null> {
    const row = await this.prisma.endpoint.findFirst({
      where: { id: endpointId, tenantId },
      include: {
        secrets: {
          where: { isPrimary: true, revokedAt: null },
          select: { version: true },
          take: 1
        }
      }
    });

    return row ? mapEndpointWithVersion(row) : null;
  }

  async listForTenant(
    tenantId: string,
    options: { status?: EndpointStatus; limit: number; cursor?: string }
  ): Promise<{ items: EndpointWithPrimaryVersion[]; nextCursor: string | null; hasMore: boolean }> {
    const rows = await this.prisma.endpoint.findMany({
      where: {
        tenantId,
        status: options.status ?? { not: "ARCHIVED" },
        ...(options.cursor ? { id: { lt: options.cursor } } : {})
      },
      include: {
        secrets: {
          where: { isPrimary: true, revokedAt: null },
          select: { version: true },
          take: 1
        }
      },
      orderBy: { id: "desc" },
      take: options.limit + 1
    });

    const hasMore = rows.length > options.limit;
    const sliced = hasMore ? rows.slice(0, options.limit) : rows;
    const items = sliced.map(mapEndpointWithVersion);
    const nextCursor = hasMore ? items[items.length - 1]!.id : null;

    return { items, nextCursor, hasMore };
  }

  async updateForTenant(
    tenantId: string,
    endpointId: string,
    data: UpdateEndpointRecordParams
  ): Promise<EndpointWithPrimaryVersion | null> {
    const resetCircuitFields =
      data.status === "ACTIVE"
        ? {
            consecutiveFailures: 0,
            circuitState: "CLOSED" as const,
            circuitOpenedAt: null,
            circuitOpenUntil: null
          }
        : {};

    const updated = await this.prisma.endpoint.updateMany({
      where: {
        id: endpointId,
        tenantId,
        status: { not: "ARCHIVED" }
      },
      data: {
        ...data,
        ...resetCircuitFields
      }
    });

    if (updated.count === 0) {
      return null;
    }

    return this.findByIdForTenant(tenantId, endpointId);
  }

  async archiveForTenant(
    tenantId: string,
    endpointId: string
  ): Promise<ArchiveEndpointResult | null> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.endpoint.findFirst({
        where: { id: endpointId, tenantId }
      });

      if (!existing) {
        return null;
      }

      const archivedAt = existing.archivedAt ?? new Date();
      const endpoint =
        existing.status === "ARCHIVED"
          ? existing
          : await tx.endpoint.update({
              where: { id: endpointId },
              data: {
                status: "ARCHIVED",
                archivedAt
              }
            });

      const cancelled = await tx.delivery.updateMany({
        where: {
          tenantId,
          endpointId,
          status: { in: ["PENDING", "RETRYING"] }
        },
        data: {
          status: "CANCELLED",
          nextAttemptAt: null
        }
      });

      return {
        endpoint,
        cancelledDeliveries: cancelled.count
      };
    });
  }

  async rotateSecretForTenant(
    tenantId: string,
    endpointId: string,
    params: { encryptedSecret: string; gracePeriodHours: number }
  ): Promise<RotateSecretOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const endpoint = await tx.endpoint.findFirst({
        where: { id: endpointId, tenantId },
        select: { id: true, status: true }
      });

      if (!endpoint) {
        return { kind: "not_found" };
      }

      if (endpoint.status === "ARCHIVED") {
        return { kind: "archived" };
      }

      const latest = await tx.endpointSecret.findFirst({
        where: { endpointId },
        orderBy: { version: "desc" },
        select: { version: true }
      });

      const nextVersion = (latest?.version ?? 0) + 1;
      const now = new Date();
      const previousSecretExpiresAt = new Date(
        now.getTime() + params.gracePeriodHours * 60 * 60 * 1000
      );

      // Demote existing primary secret(s) with overlapping grace window
      await tx.endpointSecret.updateMany({
        where: {
          endpointId,
          isPrimary: true,
          revokedAt: null
        },
        data: {
          isPrimary: false,
          expiresAt: previousSecretExpiresAt
        }
      });

      await tx.endpointSecret.create({
        data: {
          id: generateId("sec"),
          endpointId,
          encryptedSecret: params.encryptedSecret,
          version: nextVersion,
          isPrimary: true,
          expiresAt: null
        }
      });

      return {
        kind: "rotated",
        endpointId,
        secretVersion: nextVersion,
        previousSecretExpiresAt
      };
    });
  }
}
