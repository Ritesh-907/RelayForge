import type { NextFunction, Request, RequestHandler, Response } from "express";
import { getEnv } from "../../config/env.js";
import { getLogger } from "../../infrastructure/logging/logger.js";
import { getRedis } from "../../infrastructure/redis/client.js";
import { AppError } from "../../shared/errors.js";

const RATE_LIMIT_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
return { current, ttl }
`;

export interface RateLimiterOptions {
  scope: "api" | "events";
  maxRequestsOverride?: number;
  windowMsOverride?: number;
}

/**
 * Per-tenant fixed-window Redis rate limiter. Runs after `authenticateTenant`.
 * Fails open with a warning log if Redis is unavailable so ingestion durability
 * is preserved via PostgreSQL.
 */
export function createTenantRateLimiter(
  options: RateLimiterOptions
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const env = getEnv();
    if (!env.RATE_LIMIT_ENABLED || !req.tenantId) {
      next();
      return;
    }

    const windowMs = options.windowMsOverride ?? env.RATE_LIMIT_WINDOW_MS;
    const maxRequests =
      options.maxRequestsOverride ??
      (options.scope === "events"
        ? env.RATE_LIMIT_EVENT_MAX_REQUESTS
        : env.RATE_LIMIT_MAX_REQUESTS);

    const key = `rl:${options.scope}:${req.tenantId}`;

    try {
      const redis = getRedis();
      if (redis.status === "wait") {
        await redis.connect();
      }

      const rawResult = (await redis.eval(
        RATE_LIMIT_LUA,
        1,
        key,
        String(windowMs)
      )) as [number, number];

      const current = Number(rawResult[0]);
      const pttl = Math.max(0, Number(rawResult[1]));
      const resetSeconds = Math.max(1, Math.ceil(pttl / 1000));
      const remaining = Math.max(0, maxRequests - current);

      res.setHeader("RateLimit-Limit", String(maxRequests));
      res.setHeader("RateLimit-Remaining", String(remaining));
      res.setHeader("RateLimit-Reset", String(resetSeconds));

      if (current > maxRequests) {
        res.setHeader("Retry-After", String(resetSeconds));
        next(
          new AppError({
            statusCode: 429,
            code: "RATE_LIMIT_EXCEEDED",
            message: "Rate limit exceeded for tenant"
          })
        );
        return;
      }

      next();
    } catch (err) {
      getLogger().warn(
        { err, tenantId: req.tenantId, scope: options.scope },
        "Rate limiter Redis error; failing open"
      );
      next();
    }
  };
}

/**
 * Per-IP fixed-window Redis rate limiter for unauthenticated auth endpoints
 * (`/signup`, `/login`, `/refresh`).
 */
export function createIpRateLimiter(): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const env = getEnv();
    if (!env.RATE_LIMIT_ENABLED) {
      next();
      return;
    }

    const windowMs = env.RATE_LIMIT_WINDOW_MS;
    const maxRequests = env.AUTH_RATE_LIMIT_MAX_REQUESTS;
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `rl:auth:${ip}`;

    try {
      const redis = getRedis();
      if (redis.status === "wait") {
        await redis.connect();
      }

      const rawResult = (await redis.eval(
        RATE_LIMIT_LUA,
        1,
        key,
        String(windowMs)
      )) as [number, number];

      const current = Number(rawResult[0]);
      const pttl = Math.max(0, Number(rawResult[1]));
      const resetSeconds = Math.max(1, Math.ceil(pttl / 1000));
      const remaining = Math.max(0, maxRequests - current);

      res.setHeader("RateLimit-Limit", String(maxRequests));
      res.setHeader("RateLimit-Remaining", String(remaining));
      res.setHeader("RateLimit-Reset", String(resetSeconds));

      if (current > maxRequests) {
        res.setHeader("Retry-After", String(resetSeconds));
        next(
          new AppError({
            statusCode: 429,
            code: "RATE_LIMIT_EXCEEDED",
            message: "Too many authentication requests; please retry later"
          })
        );
        return;
      }

      next();
    } catch (err) {
      getLogger().warn({ err, ip }, "Auth IP rate limiter error; failing open");
      next();
    }
  };
}
