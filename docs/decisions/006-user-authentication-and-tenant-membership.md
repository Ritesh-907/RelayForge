# ADR-006: User Authentication, Tenant Membership & Unified Auth Middleware

- **Status:** Accepted
- **Date:** 2026-12-04
- **Context:** Adding end-user signup, login, password hashing, JWT access/refresh tokens, and tenant membership management on top of RelayForge's existing tenant API-key platform.

## Context & Problem
RelayForge's MVP authenticates server-to-server callers using tenant-scoped API keys (`rf_live_...`). Supporting a user-facing portal or dashboard requires:
1. User registration (`signup`) and sign-in (`login`) with secure password storage.
2. Short-lived stateless JWT access tokens paired with revocable, rotating refresh tokens (`refresh`, `logout`).
3. Multi-tenant user membership (`User` <-> `TenantMembership` <-> `Tenant` with roles `OWNER | ADMIN | MEMBER`) and self-service API key management.
4. Zero breaking changes to existing `Authorization: Bearer rf_live_...` API-key clients.

## Decisions

### 1. Password Hashing: Node.js `crypto.scrypt` + Constant-Time Verification
- Hash passwords with Node's built-in memory-hard `crypto.scrypt` (`N=16384, r=8, p=1, keylen=64`) and a 16-byte CSPRNG salt (`scrypt$16384$8$1$<saltB64>$<hashB64>`).
- Compare digests via `crypto.timingSafeEqual`.
- On `login` for non-existent emails, execute a dummy `scrypt` verification against a constant dummy hash to prevent email-existence timing side channels.

### 2. Token Architecture: HS256 Access JWT + Rotating Stateful Refresh Tokens
- **Access Token (JWT HS256):** Signed with `JWT_SECRET` (minimum 32 characters), enforcing `alg === "HS256"` and `typ === "JWT"` on verification (preventing `alg: none` or key-confusion attacks). Contains `{ sub: userId, tenantId, role, type: "access", iat, exp }`. Short TTL (`JWT_ACCESS_TTL_SECONDS`, default `900s`).
- **Refresh Token:** Opaque 32-byte CSPRNG secret (`rf_rtk_...`) stored as SHA-256 `tokenHash` in `refresh_tokens` (`JWT_REFRESH_TTL_DAYS`, default `7` days).
- **Rotation & Reuse Detection:** `/api/v1/auth/refresh` atomically revokes the presented refresh token and issues a fresh pair. If an already-revoked refresh token is presented (replay/theft indicator), all active refresh tokens for that user are immediately revoked and `401 Unauthorized` is returned.

### 3. Unified Bearer Middleware (`authenticateTenant`)
- `Authorization: Bearer <token>` inspects the token prefix:
  - `rf_live_...` → Tenant API key lookup (`api_keys.key_hash`).
  - Any JWT (`eyJ...` or non-`rf_live_` token) → Verifies HS256 JWT, resolves target `tenantId` (from optional `X-Tenant-Id` header or token claim), and verifies an active `TenantMembership` row in PostgreSQL so removed members lose access immediately.
- All existing `/api/v1/endpoints`, `/api/v1/events`, and `/api/v1/deliveries` routes work identically with either authentication method.

### 4. Abuse Protection & Optional CORS
- `/api/v1/auth/signup` and `/api/v1/auth/login` are protected by an IP-keyed Redis rate limiter (`rl:auth:<ip>`).
- `CORS_ALLOWED_ORIGINS` (comma-separated) enables CORS headers only when explicitly configured; disabled by default.

## Consequences
- **Positive:** Zero native C++ addon build issues on Windows/Docker (`node:crypto` scrypt + HS256), immediate revocation on logout/membership removal, and full backward compatibility with server-to-server API keys.
- **Negative / Trade-off:** Checking `TenantMembership` on JWT requests adds one indexed DB lookup per API call (negligible vs PostgreSQL delivery/event operations, and guarantees instant revocation).
