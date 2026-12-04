import type { NextFunction, Request, Response } from "express";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { hashApiKey } from "../../services/signature.js";
import { unauthorized } from "../../shared/errors.js";

export function requireTenantId(req: Request): string {
  if (!req.tenantId) {
    throw unauthorized();
  }
  return req.tenantId;
}

/**
 * Authenticates requests using `Authorization: Bearer <api_key>` and attaches
 * `req.tenantId` and `req.apiKeyId`.
 */
export async function authenticateTenant(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.header("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    next(unauthorized("Missing or malformed Authorization Bearer header"));
    return;
  }

  const rawKey = authHeader.slice("Bearer ".length).trim();
  if (!rawKey) {
    next(unauthorized("Missing API key"));
    return;
  }

  try {
    const keyHash = hashApiKey(rawKey);
    const prisma = getPrisma();
    const apiKey = await prisma.apiKey.findUnique({
      where: { keyHash },
      select: { id: true, tenantId: true, revokedAt: true }
    });

    if (!apiKey || apiKey.revokedAt !== null) {
      next(unauthorized("Invalid or revoked API key"));
      return;
    }

    req.tenantId = apiKey.tenantId;
    req.apiKeyId = apiKey.id;

    // Best-effort non-blocking lastUsedAt update
    void prisma.apiKey
      .update({
        where: { id: apiKey.id },
        data: { lastUsedAt: new Date() }
      })
      .catch(() => undefined);

    next();
  } catch (err) {
    next(err);
  }
}
