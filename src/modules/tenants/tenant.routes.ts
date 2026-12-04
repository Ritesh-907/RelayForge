import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../api/middleware/async-handler.js";
import { getEnv } from "../../config/env.js";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { AppError, unauthorized } from "../../shared/errors.js";
import { TenantRepository } from "./tenant.repository.js";

const createTenantSchema = z.object({
  name: z.string().trim().min(1).max(120),
  keyName: z.string().trim().min(1).max(120).optional()
});

function timingSafeMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createAdminTenantRouter(): Router {
  const router = Router();
  const repo = new TenantRepository(getPrisma());

  router.post(
    "/",
    asyncHandler(async (req, res) => {
      const env = getEnv();
      if (!env.ADMIN_API_KEY) {
        throw new AppError({
          statusCode: 403,
          code: "FORBIDDEN",
          message: "Admin tenant provisioning API is disabled"
        });
      }

      const providedKey = req.header("x-admin-key");
      if (!providedKey || !timingSafeMatch(providedKey, env.ADMIN_API_KEY)) {
        throw unauthorized("Invalid or missing X-Admin-Key");
      }

      const input = createTenantSchema.parse(req.body);
      const created = await repo.createTenantWithApiKey(
        input.name,
        input.keyName ?? "default"
      );

      res.status(201).json({
        data: {
          tenantId: created.tenant.id,
          name: created.tenant.name,
          apiKeyId: created.apiKeyId,
          keyPrefix: created.keyPrefix,
          apiKey: created.rawApiKey,
          createdAt: created.tenant.createdAt.toISOString()
        }
      });
    })
  );

  return router;
}
