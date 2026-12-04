import type { NextFunction, Request, Response } from "express";
import { getEnv } from "../../config/env.js";

/**
 * Env-controlled CORS middleware. Disabled when `CORS_ALLOWED_ORIGINS` is empty.
 */
export function corsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const allowedOrigins = getEnv().CORS_ALLOWED_ORIGINS;
  if (allowedOrigins.length === 0) {
    next();
    return;
  }

  const origin = req.header("origin");
  if (origin && (allowedOrigins.includes("*") || allowedOrigins.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET,POST,PATCH,DELETE,OPTIONS"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization,Content-Type,Idempotency-Key,X-Tenant-Id,X-Admin-Key,X-Request-Id"
    );
  }

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  next();
}
