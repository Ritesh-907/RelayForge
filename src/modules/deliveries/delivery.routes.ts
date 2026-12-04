import { Router } from "express";
import { asyncHandler } from "../../api/middleware/async-handler.js";
import { authenticateTenant } from "../../api/middleware/auth.js";
import { createTenantRateLimiter } from "../../api/middleware/rate-limit.js";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { DeliveryController } from "./delivery.controller.js";
import { DeliveryRepository } from "./delivery.repository.js";
import { DeliveryService } from "./delivery.service.js";

export function createDeliveryRouter(): Router {
  const router = Router();
  const repository = new DeliveryRepository(getPrisma());
  const service = new DeliveryService(repository);
  const controller = new DeliveryController(service);

  router.use(authenticateTenant);
  router.use(createTenantRateLimiter({ scope: "api" }));

  router.get("/", asyncHandler(controller.list));
  router.get("/:id", asyncHandler(controller.getById));
  router.post("/:id/replay", asyncHandler(controller.replay));

  return router;
}
