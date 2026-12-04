import { DeliveryStatus } from "@prisma/client";
import { disconnectPrisma, getPrisma } from "../src/infrastructure/database/prisma.js";
import { DeliveryRepository } from "../src/modules/deliveries/delivery.repository.js";

async function main(): Promise<void> {
  const [command, arg1] = process.argv.slice(2);
  const prisma = getPrisma();

  switch (command) {
    case "stats": {
      const [deliveries, unpublishedOutbox, endpoints] = await Promise.all([
        prisma.delivery.groupBy({ by: ["status"], _count: { _all: true } }),
        prisma.outboxEvent.count({ where: { publishedAt: null } }),
        prisma.endpoint.groupBy({
          by: ["status", "circuitState"],
          _count: { _all: true }
        })
      ]);
      console.log("Deliveries by status:", deliveries);
      console.log("Unpublished outbox events:", unpublishedOutbox);
      console.log("Endpoints by status/circuit:", endpoints);
      return;
    }

    case "deliveries:list": {
      const status = arg1 as DeliveryStatus | undefined;
      const rows = await prisma.delivery.findMany({
        where: status ? { status } : undefined,
        orderBy: { id: "desc" },
        take: 25,
        select: {
          id: true,
          tenantId: true,
          endpointId: true,
          status: true,
          generation: true,
          attemptCount: true,
          lastHttpStatus: true,
          lastErrorCode: true,
          createdAt: true
        }
      });
      console.table(rows);
      return;
    }

    case "deliveries:inspect": {
      if (!arg1) throw new Error("Usage: deliveries:inspect <deliveryId>");
      const delivery = await prisma.delivery.findUnique({
        where: { id: arg1 },
        include: {
          attempts: { orderBy: [{ generation: "asc" }, { attemptNumber: "asc" }] }
        }
      });
      if (!delivery) {
        console.error(`Delivery ${arg1} not found`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(delivery, null, 2));
      return;
    }

    case "deliveries:replay": {
      if (!arg1) throw new Error("Usage: deliveries:replay <deliveryId>");
      const existing = await prisma.delivery.findUnique({
        where: { id: arg1 },
        select: { tenantId: true }
      });
      if (!existing) {
        console.error(`Delivery ${arg1} not found`);
        process.exitCode = 1;
        return;
      }
      const repo = new DeliveryRepository(prisma);
      const outcome = await repo.replayForTenant(existing.tenantId, arg1);
      console.log(JSON.stringify(outcome, null, 2));
      return;
    }

    case "endpoints:list": {
      const rows = await prisma.endpoint.findMany({
        where: arg1 ? { tenantId: arg1 } : undefined,
        orderBy: { id: "desc" },
        take: 25,
        select: {
          id: true,
          tenantId: true,
          url: true,
          status: true,
          circuitState: true,
          consecutiveFailures: true,
          rateLimitPerSec: true,
          eventTypes: true
        }
      });
      console.table(rows);
      return;
    }

    case "endpoints:pause": {
      if (!arg1) throw new Error("Usage: endpoints:pause <endpointId>");
      const updated = await prisma.endpoint.update({
        where: { id: arg1 },
        data: { status: "PAUSED" },
        select: { id: true, status: true }
      });
      console.log(updated);
      return;
    }

    case "endpoints:resume": {
      if (!arg1) throw new Error("Usage: endpoints:resume <endpointId>");
      const updated = await prisma.endpoint.update({
        where: { id: arg1 },
        data: {
          status: "ACTIVE",
          consecutiveFailures: 0,
          circuitState: "CLOSED",
          circuitOpenedAt: null,
          circuitOpenUntil: null
        },
        select: { id: true, status: true, circuitState: true }
      });
      console.log(updated);
      return;
    }

    default:
      console.log(
        [
          "RelayForge Operational CLI",
          "Commands:",
          "  stats",
          "  deliveries:list [PENDING|PROCESSING|RETRYING|DELIVERED|DEAD_LETTERED|CANCELLED]",
          "  deliveries:inspect <deliveryId>",
          "  deliveries:replay <deliveryId>",
          "  endpoints:list [tenantId]",
          "  endpoints:pause <endpointId>",
          "  endpoints:resume <endpointId>"
        ].join("\n")
      );
  }
}

void main()
  .catch((err) => {
    console.error("CLI error:", err);
    process.exitCode = 1;
  })
  .finally(() => disconnectPrisma());
