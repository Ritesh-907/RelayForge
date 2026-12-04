import crypto from "node:crypto";
import type { MembershipRole } from "@prisma/client";
import { unauthorized } from "../shared/errors.js";

export interface AccessTokenClaims {
  sub: string;
  tenantId: string;
  role: MembershipRole;
  type: "access";
  iat: number;
  exp: number;
}

const HEADER_B64 = Buffer.from(
  JSON.stringify({ alg: "HS256", typ: "JWT" }),
  "utf8"
).toString("base64url");

function signInput(input: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(input, "utf8")
    .digest("base64url");
}

/**
 * Issues an HS256-signed JWT access token.
 */
export function signAccessToken(params: {
  userId: string;
  tenantId: string;
  role: MembershipRole;
  secret: string;
  ttlSeconds: number;
  nowSeconds?: number;
}): string {
  const iat = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = iat + params.ttlSeconds;

  const claims: AccessTokenClaims = {
    sub: params.userId,
    tenantId: params.tenantId,
    role: params.role,
    type: "access",
    iat,
    exp
  };

  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url"
  );
  const signingInput = `${HEADER_B64}.${payloadB64}`;
  const sig = signInput(signingInput, params.secret);
  return `${signingInput}.${sig}`;
}

/**
 * Verifies an HS256 JWT access token, rejecting `alg: none`, invalid
 * signatures, malformed claims, and expired tokens.
 */
export function verifyAccessToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): AccessTokenClaims {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw unauthorized("Malformed access token");
  }

  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  if (!headerB64 || !payloadB64 || !sigB64) {
    throw unauthorized("Malformed access token");
  }

  let header: { alg?: unknown; typ?: unknown };
  try {
    header = JSON.parse(
      Buffer.from(headerB64, "base64url").toString("utf8")
    ) as { alg?: unknown; typ?: unknown };
  } catch {
    throw unauthorized("Invalid access token header");
  }

  if (header.alg !== "HS256" || header.typ !== "JWT") {
    throw unauthorized("Unsupported JWT algorithm or type");
  }

  const expectedSig = signInput(`${headerB64}.${payloadB64}`, secret);
  const actualBuf = Buffer.from(sigB64, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    actualBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(actualBuf, expectedBuf)
  ) {
    throw unauthorized("Invalid access token signature");
  }

  let claims: Partial<AccessTokenClaims>;
  try {
    claims = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8")
    ) as Partial<AccessTokenClaims>;
  } catch {
    throw unauthorized("Invalid access token payload");
  }

  if (
    claims.type !== "access" ||
    typeof claims.sub !== "string" ||
    typeof claims.tenantId !== "string" ||
    typeof claims.role !== "string" ||
    typeof claims.exp !== "number" ||
    typeof claims.iat !== "number"
  ) {
    throw unauthorized("Missing required access token claims");
  }

  if (nowSeconds >= claims.exp) {
    throw unauthorized("Access token has expired");
  }

  return claims as AccessTokenClaims;
}

export interface GeneratedRefreshToken {
  rawToken: string;
  tokenHash: string;
}

/**
 * Generates an opaque CSPRNG refresh token (`rf_rtk_...`) and its SHA-256 hash.
 */
export function generateRefreshToken(): GeneratedRefreshToken {
  const rawToken = `rf_rtk_${crypto.randomBytes(32).toString("base64url")}`;
  return {
    rawToken,
    tokenHash: hashRefreshToken(rawToken)
  };
}

export function hashRefreshToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}
