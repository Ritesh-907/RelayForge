# ADR-004: Endpoint Security, Secret Rotation, and SSRF Defense-in-Depth

- **Status:** Accepted (Proposed for Review)
- **Date:** 2026-12-04
- **Context:** README Sections 9 & 10 require HMAC-SHA256 signing, secret rotation without breaking in-flight deliveries, tenant auth, and comprehensive SSRF protection.

## Decisions

### 1. Platform Authentication: Tenant-Scoped Bearer API Keys
- External callers authenticate to `/api/v1/*` via `Authorization: Bearer <api_key>`.
- Keys are stored in `api_keys` as `keyPrefix` + `SHA-256(key)` (`keyHash`). Plaintext API keys are never persisted.
- Tenant provisioning for MVP is handled via a database seed/CLI script (`npm run db:seed` / `scripts/create-tenant.ts`) and an optional `ADMIN_API_KEY`-gated `POST /api/v1/admin/tenants` endpoint (disabled if `ADMIN_API_KEY` is unset).

### 2. Endpoint Secret Storage & Zero-Downtime Rotation
- Endpoint signing secrets (`whsec_<base64url>`) are encrypted at rest with **AES-256-GCM** using a 32-byte `ENCRYPTION_KEY` environment variable.
- Plaintext secrets are returned only on creation (`POST /api/v1/endpoints`) and rotation (`POST /api/v1/endpoints/:id/rotate-secret`).
- Rotation (`rotate-secret`) issues a new `EndpointSecret` (`isPrimary = true`) and sets `expiresAt = NOW() + graceHours` (default `24h`) on the previous secret.
- During the overlap window, `WebhookSender` signs outbound payloads with **all active, non-expired, non-revoked secrets**, emitting comma-separated signatures: `X-RelayForge-Signature: v1=<new_sig>,v1=<old_sig>`. Receivers verify if any signature matches in constant time (`crypto.timingSafeEqual`).

### 3. SSRF Prevention via `undici` DNS-Pinning & Disabled Redirects
- Standard `fetch(url)` is vulnerable to TOCTOU DNS rebinding (resolving a public IP at check time, then resolving `127.0.0.1` at connect time) and redirect bypasses (`302 -> http://169.254.169.254/...`).
- **Decision:** Use `undici` directly with:
  1. `maxRedirections: 0` (redirects are never followed automatically; `3xx` is treated as `HTTP_REDIRECT_BLOCKED`).
  2. Custom `undici.Agent` `connect.lookup` hook that resolves DNS via `dns.lookup(hostname, { all: true })`, validates **every** returned IPv4/IPv6 address (including IPv4-mapped IPv6 like `::ffff:127.0.0.1`) via `ipaddr.js` against loopback, private RFC1918, link-local (`169.254.0.0/16` metadata), CGNAT (`100.64.0.0/10`), multicast, and reserved ranges, and pins the validated IP directly to the socket connection.
  3. Startup guard: `ALLOW_PRIVATE_WEBHOOK_TARGETS=true` is strictly forbidden when `NODE_ENV=production` (process refuses to boot).

## Consequences
- **Positive:** Eliminates DNS rebinding, IPv4-mapped IPv6 bypasses, redirect SSRF, and rotation-induced webhook verification outages.
- **Negative / Trade-off:** Requires managing an `ENCRYPTION_KEY` in `.env` (documented in `.env.example` with a generator command) and using `undici` Agent options instead of bare `globalThis.fetch`.
