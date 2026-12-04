import express, { type Express } from "express";
import { pinoHttp } from "pino-http";
import { getEnv } from "../config/env.js";
import { getLogger } from "../infrastructure/logging/logger.js";
import { httpMetricsMiddleware } from "../infrastructure/metrics/metrics.js";
import { createAuthRouter } from "../modules/auth/auth.routes.js";
import { createDeliveryRouter } from "../modules/deliveries/delivery.routes.js";
import { createEndpointRouter } from "../modules/endpoints/endpoint.routes.js";
import { createEventRouter } from "../modules/events/event.routes.js";
import { createAdminTenantRouter } from "../modules/tenants/tenant.routes.js";
import { notFound } from "../shared/errors.js";
import { createDocsRouter } from "./docs/openapi.js";
import { corsMiddleware } from "./middleware/cors.js";
import { errorHandler } from "./middleware/error-handler.js";
import { requestIdMiddleware } from "./middleware/request-id.js";
import { createHealthRouter } from "./routes/health.routes.js";
import { createMetricsRouter } from "./routes/metrics.routes.js";

export function createApp(): Express {
  const env = getEnv();
  const logger = getLogger();
  const app = express();

  app.disable("x-powered-by");
  app.use(corsMiddleware);
  app.use(requestIdMiddleware);
  app.use(httpMetricsMiddleware);

  if (env.LOG_LEVEL !== "silent") {
    app.use(
      pinoHttp({
        logger,
        genReqId: (req) => req.requestId ?? "req_unknown",
        customProps: (req) => ({
          tenantId: req.tenantId
        })
      })
    );
  }

  app.use(express.json({ limit: env.MAX_EVENT_PAYLOAD_BYTES }));

  app.use("/", createHealthRouter());
  app.use("/", createMetricsRouter());
  app.use("/", createDocsRouter());
  app.use("/api/v1/auth", createAuthRouter());
  app.use("/api/v1/admin/tenants", createAdminTenantRouter());
  app.use("/api/v1/endpoints", createEndpointRouter());
  app.use("/api/v1/events", createEventRouter());
  app.use("/api/v1/deliveries", createDeliveryRouter());

  app.use((_req, _res, next) => {
    next(notFound("Route"));
  });

  app.use(errorHandler);

  return app;
}
