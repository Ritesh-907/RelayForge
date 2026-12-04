import { Router } from "express";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { getRedis } from "../../infrastructure/redis/client.js";
import { asyncHandler } from "../middleware/async-handler.js";

export function createHealthRouter(): Router {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "relayforge-api",
      uptimeSeconds: Number(process.uptime().toFixed(2))
    });
  });

  router.get(
    "/ready",
    asyncHandler(async (_req, res) => {
      const checks: Record<
        string,
        { status: "up" | "down"; latencyMs?: number; error?: string }
      > = {};

      const pgStart = Date.now();
      try {
        await getPrisma().$queryRaw`SELECT 1`;
        checks.postgres = { status: "up", latencyMs: Date.now() - pgStart };
      } catch (err) {
        checks.postgres = {
          status: "down",
          error: err instanceof Error ? err.message : "Database check failed"
        };
      }

      const redisStart = Date.now();
      try {
        const redis = getRedis();
        if (redis.status === "wait") {
          await redis.connect();
        }
        await redis.ping();
        checks.redis = { status: "up", latencyMs: Date.now() - redisStart };
      } catch (err) {
        checks.redis = {
          status: "down",
          error: err instanceof Error ? err.message : "Redis check failed"
        };
      }

      const allUp =
        checks.postgres.status === "up" && checks.redis.status === "up";

      res.status(allUp ? 200 : 503).json({
        status: allUp ? "ready" : "not_ready",
        checks
      });
    })
  );

  return router;
}
