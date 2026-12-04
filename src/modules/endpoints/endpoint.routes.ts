import { Router } from "express";
import { asyncHandler } from "../../api/middleware/async-handler.js";
import { authenticateTenant } from "../../api/middleware/auth.js";
import { createTenantRateLimiter } from "../../api/middleware/rate-limit.js";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { EndpointController } from "./endpoint.controller.js";
import { EndpointRepository } from "./endpoint.repository.js";
import { EndpointService } from "./endpoint.service.js";

export function createEndpointRouter(): Router {
  const router = Router();
  const repository = new EndpointRepository(getPrisma());
  const service = new EndpointService(repository);
  const controller = new EndpointController(service);

  router.use(authenticateTenant);
  router.use(createTenantRateLimiter({ scope: "api" }));

  router.post("/", asyncHandler(controller.create));
  router.get("/", asyncHandler(controller.list));
  router.get("/:id", asyncHandler(controller.getById));
  router.patch("/:id", asyncHandler(controller.update));
  router.post("/:id/rotate-secret", asyncHandler(controller.rotateSecret));
  router.delete("/:id", asyncHandler(controller.archive));

  return router;
}
