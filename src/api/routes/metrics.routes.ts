import { Router } from "express";
import { asyncHandler } from "../../api/middleware/async-handler.js";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { renderPrometheusMetrics } from "../../infrastructure/metrics/metrics.js";

export function createMetricsRouter(): Router {
  const router = Router();

  router.get(
    "/metrics",
    asyncHandler(async (_req, res) => {
      const body = await renderPrometheusMetrics(getPrisma());
      res
        .status(200)
        .type("text/plain; version=0.0.4; charset=utf-8")
        .send(body);
    })
  );

  return router;
}
