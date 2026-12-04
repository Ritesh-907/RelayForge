import type { NextFunction, Request, Response } from "express";
import { getEnv } from "../../config/env.js";
import { getPrisma } from "../../infrastructure/database/prisma.js";
import { verifyAccessToken } from "../../services/jwt.js";
import { hashApiKey } from "../../services/signature.js";
import { unauthorized } from "../../shared/errors.js";

export function requireTenantId(req: Request): string {
  if (!req.tenantId) {
    throw unauthorized();
  }
  return req.tenantId;
}

export function requireUserId(req: Request): string {
  if (!req.userId) {
    throw unauthorized("User JWT authentication is required");
  }
  return req.userId;
}

function extractBearerToken(req: Request): string {
  const authHeader = req.header("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw unauthorized("Missing or malformed Authorization Bearer header");
  }
  const rawToken = authHeader.slice("Bearer ".length).trim();
  if (!rawToken) {
    throw unauthorized("Missing bearer token");
  }
  return rawToken;
}

async function attachJwtContext(req: Request, rawToken: string): Promise<void> {
  const env = getEnv();
  const claims = verifyAccessToken(rawToken, env.JWT_SECRET);
  const requestedTenant = req.header("x-tenant-id")?.trim();
  const targetTenantId = requestedTenant || claims.tenantId;

  const membership = await getPrisma().tenantMembership.findUnique({
    where: {
      userId_tenantId: {
        userId: claims.sub,
        tenantId: targetTenantId
      }
    },
    select: { role: true }
  });

  if (!membership) {
    throw unauthorized("User does not have access to this tenant");
  }

  req.userId = claims.sub;
  req.tenantId = targetTenantId;
  req.membershipRole = membership.role;
}

/**
 * Authenticates requests using EITHER a tenant API key (`rf_live_...`) OR
 * a user JWT access token, attaching `req.tenantId` (and `req.userId` for JWTs).
 */
export async function authenticateTenant(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const rawToken = extractBearerToken(req);

    if (!rawToken.startsWith("rf_live_")) {
      await attachJwtContext(req, rawToken);
      next();
      return;
    }

    const keyHash = hashApiKey(rawToken);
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

/**
 * Authenticates requests strictly via a User JWT access token (rejects API keys).
 */
export async function authenticateUserJwt(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const rawToken = extractBearerToken(req);
    if (rawToken.startsWith("rf_live_")) {
      next(unauthorized("User JWT authentication is required for this route"));
      return;
    }
    await attachJwtContext(req, rawToken);
    next();
  } catch (err) {
    next(err);
  }
}
