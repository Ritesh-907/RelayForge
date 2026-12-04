import { Router } from "express";
import { asyncHandler } from "../../api/middleware/async-handler.js";
import { authenticateTenant } from "../../api/middleware/auth.js";
import { createTenantRateLimiter } from "../../api/middleware/rate-limit.js";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { EventController } from "./event.controller.js";
import { EventRepository } from "./event.repository.js";
import { EventService } from "./event.service.js";

export function createEventRouter(): Router {
  const router = Router();
  const repository = new EventRepository(getPrisma());
  const service = new EventService(repository);
  const controller = new EventController(service);

  router.use(authenticateTenant);
  router.use(createTenantRateLimiter({ scope: "events" }));

  router.post("/", asyncHandler(controller.publish));
  router.get("/:id", asyncHandler(controller.getById));

  return router;
}
