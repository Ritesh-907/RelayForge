import { Router } from "express";
import { asyncHandler } from "../../api/middleware/async-handler.js";
import { authenticateUserJwt } from "../../api/middleware/auth.js";
import { createIpRateLimiter } from "../../api/middleware/rate-limit.js";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { AuthController } from "./auth.controller.js";
import { AuthRepository } from "./auth.repository.js";
import { AuthService } from "./auth.service.js";

export function createAuthRouter(): Router {
  const router = Router();
  const repo = new AuthRepository(getPrisma());
  const service = new AuthService(repo);
  const controller = new AuthController(service);

  const authRateLimiter = createIpRateLimiter();

  router.post("/signup", authRateLimiter, asyncHandler(controller.signup));
  router.post("/login", authRateLimiter, asyncHandler(controller.login));
  router.post("/refresh", authRateLimiter, asyncHandler(controller.refresh));
  router.post("/logout", asyncHandler(controller.logout));

  router.get("/me", authenticateUserJwt, asyncHandler(controller.me));
  router.post(
    "/api-keys",
    authenticateUserJwt,
    asyncHandler(controller.createApiKey)
  );
  router.get(
    "/api-keys",
    authenticateUserJwt,
    asyncHandler(controller.listApiKeys)
  );
  router.delete(
    "/api-keys/:id",
    authenticateUserJwt,
    asyncHandler(controller.revokeApiKey)
  );

  return router;
}
