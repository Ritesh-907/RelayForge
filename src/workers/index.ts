import { getEnv } from "../config/env.js";
import { disconnectPrisma, getPrisma } from "../infrastructure/database/prisma.js";
import { createLogger } from "../infrastructure/logging/logger.js";
import { createRedisConnection } from "../infrastructure/redis/client.js";
import { OutboxDispatcher } from "../queue/outbox-dispatcher.js";
import { createDeliveryQueue } from "../queue/queues.js";
import { DeliveryWorker } from "./delivery.worker.js";
import { StaleLeaseReaper } from "./lease-reaper.js";

async function start(): Promise<void> {
  const env = getEnv();
  const logger = createLogger("relayforge-worker");
  const prisma = getPrisma();

  await prisma.$connect();

  const queueRedis = createRedisConnection("relayforge-queue");
  const workerRedis = createRedisConnection("relayforge-worker");
  const queue = createDeliveryQueue(queueRedis);

  const dispatcher = new OutboxDispatcher(prisma, queue, {
    pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
    batchSize: env.OUTBOX_BATCH_SIZE
  });

  const worker = new DeliveryWorker(prisma, workerRedis, {
    concurrency: env.WORKER_CONCURRENCY
  });

  const reaper = new StaleLeaseReaper(prisma);

  dispatcher.start();
  reaper.start();
  logger.info(
    {
      concurrency: env.WORKER_CONCURRENCY,
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      leaseReaperIntervalMs: env.LEASE_REAPER_INTERVAL_MS
    },
    "RelayForge worker, outbox dispatcher, and lease reaper started"
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Worker graceful shutdown started");

    const forceTimer = setTimeout(() => {
      logger.error("Worker forced shutdown after timeout");
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    await reaper.stop();
    await dispatcher.stop();
    await worker.close();
    await queue.close();
    await Promise.allSettled([
      queueRedis.quit(),
      workerRedis.quit(),
      disconnectPrisma()
    ]);

    logger.info("Worker graceful shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void start().catch((err) => {
  console.error("Failed to start RelayForge worker:", err);
  process.exit(1);
});
