import type { Server } from "node:http";
import { getEnv } from "../config/env.js";
import { disconnectPrisma, getPrisma } from "../infrastructure/database/prisma.js";
import { getLogger } from "../infrastructure/logging/logger.js";
import { disconnectRedis } from "../infrastructure/redis/client.js";
import { createApp } from "./app.js";

async function start(): Promise<void> {
  const env = getEnv();
  const logger = getLogger();

  await getPrisma().$connect();

  const app = createApp();
  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, "RelayForge API listening");
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Graceful shutdown started");

    const forceTimer = setTimeout(() => {
      logger.error("Forced shutdown after timeout");
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    server.close(async () => {
      await Promise.allSettled([disconnectPrisma(), disconnectRedis()]);
      logger.info("Graceful shutdown complete");
      process.exit(0);
    });
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void start().catch((err) => {
  console.error("Failed to start RelayForge API:", err);
  process.exit(1);
});
