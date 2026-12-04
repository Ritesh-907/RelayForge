# RelayForge Implementation Plan & Testing Strategy

> **Status:** Proposed for Review (Pre-Implementation)
> **Rule:** Do not start Phase 1 coding until this plan and accompanying architecture docs are reviewed.

---

## 1. Phase Overview & Dependency Graph

```mermaid
flowchart LR
    P0["Phase 0: Foundation & Infra"] --> P1["Phase 1: Schema, Auth & Endpoints"]
    P1 --> P2["Phase 2: Event Ingestion & Outbox Creation"]
    P2 --> P3["Phase 3: Outbox Dispatcher & Worker MVP"]
    P3 --> P4["Phase 4: Retries, Backoff, DLQ & Replay"]
    P4 --> P5["Phase 5: Security Hardening (SSRF & Rotation)"]
    P5 --> P6["Phase 6: Flaky Receiver, E2E & Docs"]
```

| Phase | Name | Dependencies | Est. Effort | Primary Milestone |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 0** | Project Foundation, Infra & Health | None | 0.5 day | TypeScript/ESLint/Vitest/Docker Compose + `/health` & `/ready` |
| **Phase 1** | Database Schema, Auth & Endpoint CRUD | Phase 0 | 1.0 day | Prisma schema + migrations, API key auth, `/endpoints` CRUD |
| **Phase 2** | Event Ingestion & Idempotency | Phase 1 | 0.5 day | `POST /events`, `GET /events/:id`, fan-out + `OutboxEvent` creation |
| **Phase 3** | Outbox Dispatcher, BullMQ & Worker MVP | Phase 2 | 1.0 day | `OutboxDispatcher`, `DeliveryWorker`, HMAC signing, happy-path delivery |
| **Phase 4** | Retry Policy, Dead-Lettering, Reaper & Replay | Phase 3 | 1.0 day | Backoff + jitter + `Retry-After`, `DEAD_LETTERED`, Lease Reaper, `/replay` |
| **Phase 5** | SSRF Defense-in-Depth & Secret Rotation | Phase 4 | 1.0 day | `undici` DNS-pinning agent, redirect block, `/rotate-secret`, rate limit |
| **Phase 6** | Flaky Receiver, Full E2E Suite & Final Docs | Phase 5 | 1.0 day | Deterministic flaky receiver, crash/Redis-outage E2E tests, OpenAPI & demo |

---

## 2. Detailed Phased Implementation Plan

### Phase 0: Project Foundation, Infrastructure & Health Probes
- **Objective & Scope:** Bootstrap the TypeScript Node.js project, linting, testing harness, Docker Compose (PostgreSQL 16 + Redis 7), environment validation, Pino logger, and Express skeleton with `/health` and `/ready`.
- **Files to Create:**
  - `package.json`, `tsconfig.json`, `.eslintrc.cjs` (or `eslint.config.mjs`), `.gitignore`, `.env.example`
  - `docker-compose.yml`, `Dockerfile`
  - `src/config/env.ts` (Zod env validation; enforces `ALLOW_PRIVATE_WEBHOOK_TARGETS=false` in `production`)
  - `src/infrastructure/logging/logger.ts` (Pino with secret redaction)
  - `src/infrastructure/database/prisma.ts`, `src/infrastructure/redis/client.ts`
  - `src/api/app.ts`, `src/api/server.ts`, `src/api/routes/health.routes.ts`, `src/api/middleware/error-handler.ts`, `src/api/middleware/request-id.ts`
  - `src/shared/ids.ts` (prefixed ULID generator), `src/shared/errors.ts`
- **Database Changes:** None (database connectivity check only).
- **API Contracts:** `GET /health` (`200`), `GET /ready` (`200` / `503`) per [docs/api.md](file:///c:/Users/Ritesh/Downloads/teast/RelayForge/docs/api.md).
- **Queue/Worker Behavior:** Redis client initialization and ping check only.
- **Validation, Security, Failure Handling & Observability:** Zod fails fast on missing `DATABASE_URL`, `REDIS_URL`, or invalid `ENCRYPTION_KEY` (must decode to 32 bytes). Graceful `SIGINT`/`SIGTERM` shutdown hooks wired in `server.ts`.
- **Tests:**
  - Unit: `env.test.ts` (rejects invalid `ENCRYPTION_KEY`, rejects `production` + `ALLOW_PRIVATE_WEBHOOK_TARGETS=true`), `ids.test.ts`.
  - Integration: `health.test.ts` (`GET /health` returns 200; `GET /ready` returns 200 with PG+Redis up, 503 when Redis mocked/down).
- **Acceptance Criteria & Evidence:** `npm run typecheck`, `npm run lint`, `npm run build`, and `npm test` pass; `docker compose up -d` brings up healthy Postgres and Redis; `/ready` returns `200 OK`.

---

### Phase 1: Database Schema, Tenant Auth & Endpoint Management
- **Objective & Scope:** Implement the full PostgreSQL/Prisma schema, initial migration (including partial index on `outbox_events`), seed/CLI tenant provisioning, Bearer API key authentication middleware, AES-256-GCM secret encryption, and `/api/v1/endpoints` CRUD.
- **Files to Create / Modify:**
  - `prisma/schema.prisma`, `prisma/migrations/<init>/migration.sql` (plus partial index SQL)
  - `prisma/seed.ts` / `scripts/create-tenant.ts`
  - `src/services/signature.ts` (CSPRNG secret generation + AES-256-GCM encrypt/decrypt)
  - `src/services/destination-validator.ts` (initial URL scheme/hostname/IP literal checks; full DNS-pinning added in Phase 5)
  - `src/api/middleware/auth.ts` (Bearer token SHA-256 verification -> `req.tenantId`)
  - `src/modules/tenants/tenant.repository.ts`
  - `src/modules/endpoints/` (`endpoint.repository.ts`, `endpoint.service.ts`, `endpoint.schema.ts`, `endpoint.controller.ts`, `endpoint.routes.ts`)
- **Database Changes & Migrations:**
  - Create tables: `tenants`, `api_keys`, `endpoints`, `endpoint_secrets`, `events`, `deliveries`, `delivery_attempts`, `outbox_events` with all FKs, unique constraints, and indexes specified in [docs/architecture.md](file:///c:/Users/Ritesh/Downloads/teast/RelayForge/docs/architecture.md).
  - Add raw SQL partial index: `CREATE INDEX idx_outbox_events_unpublished ON outbox_events (created_at ASC) WHERE published_at IS NULL;`
- **API Contracts:**
  - `POST /api/v1/endpoints` (`201 Created`, returns plaintext `secret` once)
  - `GET /api/v1/endpoints` (`200 OK`, cursor paginated, omits secrets)
  - `GET /api/v1/endpoints/:id` (`200 OK` / `404`, omits secrets)
  - `PATCH /api/v1/endpoints/:id` (`200 OK` / `404` / `409`)
  - `DELETE /api/v1/endpoints/:id` (`200 OK`, archives endpoint & cancels pending/retrying deliveries)
- **Validation, Security & Observability:** Every repository method takes `tenantId` explicitly; secrets are encrypted before DB insert and never serialized on `GET`/`PATCH`/`DELETE`.
- **Tests:**
  - Unit: AES-256-GCM round-trip encryption/decryption, API key hashing, Zod endpoint schemas, basic URL validator.
  - Integration: Endpoint CRUD lifecycle, secret omitted from `GET`, cross-tenant isolation (`Tenant B` gets `404` on `Tenant A`'s endpoint), invalid/missing Bearer key returns `401`.
- **Acceptance Criteria & Evidence:** `npx prisma migrate deploy` succeeds cleanly on fresh DB; endpoint integration suite passes with 100% tenant isolation assertions green.

---

### Phase 2: Event Ingestion, Idempotency & Transactional Outbox Creation
- **Objective & Scope:** Implement `POST /api/v1/events` and `GET /api/v1/events/:id` with atomic PostgreSQL persistence of `Event`, `Delivery` fan-out to `ACTIVE` endpoints, `OutboxEvent` creation, and tenant-scoped `Idempotency-Key` deduplication.
- **Files to Create / Modify:**
  - `src/modules/events/` (`event.repository.ts`, `event.service.ts`, `event.schema.ts`, `event.controller.ts`, `event.routes.ts`)
  - `src/api/app.ts` (register `/api/v1/events` and JSON body size limit `MAX_EVENT_PAYLOAD_BYTES`)
- **Database Changes:** None (schema already created in Phase 1). Ensure `payloadSha256` or exact `serializedPayload` comparison is handled for idempotency mismatch detection (`409`).
- **API Contracts:**
  - `POST /api/v1/events` (`202 Accepted` on new event; `200 OK` on matching idempotent retry; `409 Conflict` if same `Idempotency-Key` reused with different payload/`eventType`; `413` if payload > limit).
  - `GET /api/v1/events/:id` (`200 OK` with event + delivery summaries; `404` if missing or owned by another tenant).
- **Queue/Worker Behavior:** Events are **not** pushed directly to Redis in the API handler; `OutboxEvent` rows (`DELIVERY_INITIAL`, `generation = 1`, `expectedAttemptCount = 0`) are committed atomically inside the Prisma `$transaction`.
- **Tests:**
  - Unit: Payload serialization stability, idempotency key validation, payload mismatch detection.
  - Integration: Publishing fans out only to `ACTIVE` endpoints (ignores `PAUSED`/`DISABLED`/`ARCHIVED`), creates matching `Delivery` + `OutboxEvent` rows in one TX, idempotency key returns `200` without duplicating deliveries, concurrent duplicate `POST /events` with same key resolves cleanly via DB unique constraint, tenant isolation on `GET /events/:id`.
- **Acceptance Criteria & Evidence:** `POST /api/v1/events` returns `< 50ms` locally without touching Redis/outbound HTTP; DB inspection confirms `Event`, `Delivery`, and `OutboxEvent` rows created atomically.

---

### Phase 3: Outbox Dispatcher, BullMQ Queue & Delivery Worker MVP
- **Objective & Scope:** Build the independently runnable worker process, `OutboxDispatcher` (`FOR UPDATE SKIP LOCKED`), BullMQ `webhook-deliveries` queue, HMAC-SHA256 signing, outbound HTTP delivery via `undici`, atomic worker claiming, and `GET /api/v1/deliveries` + `GET /api/v1/deliveries/:id`.
- **Files to Create / Modify:**
  - `src/queue/queues.ts` (BullMQ Queue definition, connection factory, `jobId` builder)
  - `src/queue/outbox-dispatcher.ts` (polling loop, `SKIP LOCKED` batch claim, `queue.addBulk`, `publishedAt` update, exponential error backoff)
  - `src/services/signature.ts` (add `signWebhookPayload` & `verifyRelayForgeSignature`)
  - `src/services/webhook-sender.ts` (Undici HTTP client, exact headers, timeouts, response body truncation at 1024 bytes)
  - `src/workers/delivery.worker.ts` (atomic `Delivery` claim, sign, send, record `DeliveryAttempt`, mark `DELIVERED` on 2xx)
  - `src/workers/index.ts` (standalone worker entrypoint + graceful shutdown)
  - `src/modules/deliveries/` (`delivery.repository.ts`, `delivery.service.ts`, `delivery.controller.ts`, `delivery.routes.ts`)
- **API Contracts:**
  - `GET /api/v1/deliveries` (`200 OK`, filterable by `status`, `endpointId`, `eventId`, cursor paginated)
  - `GET /api/v1/deliveries/:id` (`200 OK` with ordered `attempts` array)
- **Queue/Worker Behavior:**
  - `OutboxDispatcher` claims up to 50 unpublished `OutboxEvent` rows where `published_at IS NULL`, computes `delay = max(0, scheduledFor - now)`, enqueues to BullMQ with `jobId = dlv:${deliveryId}:g${generation}:a${expectedAttemptCount}` and `attempts: 1`, then sets `published_at = NOW()`.
  - `DeliveryWorker` runs atomic SQL `UPDATE deliveries SET status = 'PROCESSING' ...` before HTTP I/O; duplicate jobs see 0 rows and exit cleanly.
- **Tests:**
  - Unit: HMAC signature generation & verification (valid, wrong secret, tampered body, expired timestamp), `jobId` formatting, response body snippet truncation.
  - Integration: Outbox dispatches to BullMQ; Worker delivers to local HTTP test server with verifiable `X-RelayForge-*` headers; duplicate BullMQ job does **not** send a second HTTP request; `GET /deliveries/:id` returns recorded `DeliveryAttempt`.
- **Acceptance Criteria & Evidence:** `dev:api` and `dev:worker` run as separate processes; publishing an event results in verified signed HTTP POST at a test receiver and `status = 'DELIVERED'` in PostgreSQL.

---

### Phase 4: Retry Policy, Dead-Lettering, Stale Lease Reaper & Manual Replay
- **Objective & Scope:** Implement failure classification, exponential backoff with jitter, HTTP `429` `Retry-After` handling, `RETRYING` outbox scheduling, `DEAD_LETTERED` terminal transitions, `StaleLeaseReaper` crash recovery, and `POST /api/v1/deliveries/:id/replay`.
- **Files to Create / Modify:**
  - `src/services/retry-policy.ts` (pure classification + backoff/jitter/`Retry-After` math)
  - `src/workers/delivery.worker.ts` (handle retryable vs non-retryable outcomes; write `DeliveryAttempt` + update `Delivery` + insert `OutboxEvent(DELIVERY_RETRY)` in one TX)
  - `src/workers/lease-reaper.ts` (recover stuck `PROCESSING` rows past `lockedAt + leaseTimeoutMs`)
  - `src/workers/index.ts` (start/stop `StaleLeaseReaper`)
  - `src/modules/deliveries/` (add `replay` service, controller, route)
- **API Contracts:**
  - `POST /api/v1/deliveries/:id/replay` (`202 Accepted` increments `generation`, resets `attemptCount = 0`, sets `status = 'PENDING'`, inserts `OutboxEvent(DELIVERY_REPLAY)`; returns `409` if not `DEAD_LETTERED`/`CANCELLED` or endpoint not `ACTIVE`; returns `404` for cross-tenant).
- **Queue/Worker Behavior:** Delays are handled by BullMQ delayed jobs (`delay: delayMs`) scheduled from `OutboxEvent.scheduledFor`. Workers never block on `setTimeout` for retries.
- **Tests:**
  - Unit: Retry delay calculation & jitter bounds across attempts 1..6, `maxDelay` cap, `Retry-After` integer & HTTP-date parsing + upper clamping, failure classification matrix (2xx, 408, 429, 5xx, 4xx, network errors, SSRF), state transition guards.
  - Integration: Temporary failures schedule `RETRYING` with `nextAttemptAt` and eventually succeed; max attempts exhausted transitions to `DEAD_LETTERED`; non-retryable 400 immediately transitions to `DEAD_LETTERED`; `POST /replay` increments `generation = 2` while preserving Gen 1 attempts; concurrent `POST /replay` returns one `202` and one `409`; `StaleLeaseReaper` recovers simulated crashed `PROCESSING` delivery.
- **Acceptance Criteria & Evidence:** All retry/DLQ/replay/reaper integration tests pass using fast configurable retry settings (e.g., `baseDelayMs = 50ms`).

---

### Phase 5: SSRF Defense-in-Depth, Secret Rotation & API Rate Limiting
- **Objective & Scope:** Upgrade `DestinationValidator` and `WebhookSender` to full DNS-resolving, IP-pinning `undici.Agent` SSRF protection with `maxRedirections: 0`; implement `POST /api/v1/endpoints/:id/rotate-secret` with dual-signing grace window; add Redis-backed per-tenant rate limiting.
- **Files to Create / Modify:**
  - `src/services/destination-validator.ts` (install `ipaddr.js`; implement CIDR blocklist + `createSsrfSafeLookup()`)
  - `src/services/webhook-sender.ts` (wire `undici.Agent` with custom `connect.lookup`, `maxRedirections: 0`, `64KB` response stream cap)
  - `src/workers/delivery.worker.ts` (load all active non-expired `EndpointSecret` rows, emit comma-separated `v1=` signatures; map `SSRF_BLOCKED` to `SECURITY_BLOCKED` -> immediate `DEAD_LETTERED`)
  - `src/modules/endpoints/` (add `POST /api/v1/endpoints/:id/rotate-secret`)
  - `src/api/middleware/rate-limit.ts` (Redis-backed per-tenant rate limiter)
- **API Contracts:** `POST /api/v1/endpoints/:id/rotate-secret` (`200 OK`) per [docs/api.md](file:///c:/Users/Ritesh/Downloads/teast/RelayForge/docs/api.md).
- **Tests:**
  - Unit: SSRF IP checks (`127.0.0.1`, `10.0.0.1`, `169.254.169.254`, `172.16.0.1`, `192.168.1.1`, `100.64.0.1`, `::1`, `fc00::1`, `fe80::1`, `::ffff:127.0.0.1`), DNS rebinding mock test, multi-signature verification during rotation window.
  - Integration: Registering `http://169.254.169.254` returns `422 SSRF_TARGET_REJECTED`; endpoint returning `302` redirect is not followed and dead-letters (`HTTP_REDIRECT_BLOCKED`); secret rotation emits both `v1` signatures until grace expiry; rate limit returns `429` when exceeded.
- **Acceptance Criteria & Evidence:** SSRF security suite and secret rotation tests pass; `NODE_ENV=production` refuses startup if `ALLOW_PRIVATE_WEBHOOK_TARGETS=true`.

---

### Phase 6: Flaky Receiver, E2E Resilience Suite & Operational Documentation
- **Objective & Scope:** Build `tools/flaky-receiver` with deterministic & demo modes, implement full E2E resilience tests (worker/API restarts, Redis outage, outbox recovery), generate OpenAPI/Swagger documentation, and finalize root `README` / setup scripts.
- **Files to Create / Modify:**
  - `tools/flaky-receiver/server.ts` (configurable via env/HTTP control endpoint `/__control`: `always_200`, `always_500`, `random_500`, `fail_first_n`, `rate_limit_429`, `slow`, `reset_connection`, plus HMAC signature verification toggle)
  - `src/api/docs/openapi.ts` (OpenAPI 3.1 spec + `/api/docs`)
  - `tests/e2e/` (end-to-end suite spawning/controlling API, Worker, and Flaky Receiver)
  - `scripts/demo.ts` (reproducible CLI walkthrough of Section 11 demo)
  - `README.md` / `docs/operations.md` (runbook, setup instructions, limits of at-least-once delivery)
- **Tests (E2E):**
  1. Happy path end-to-end delivery with HMAC verification at `flaky-receiver`.
  2. Deterministic `fail_first_n` (fail 2 times with 500, succeed on 3rd) -> verify 3 attempts & `DELIVERED`.
  3. Deterministic `always_500` -> verify 6 attempts & `DEAD_LETTERED`, switch receiver to `always_200`, call `POST /replay` -> verify Gen 2 succeeds and Gen 1 attempts preserved.
  4. Slow timeout (`slow` > `timeoutMs`) followed by recovery.
  5. Worker process restart (`SIGTERM` -> respawn) during active queue processing.
  6. API process restart after PostgreSQL commit + Outbox recovery after simulated dispatcher delay/crash.
  7. Redis temporary interruption (`redis.disconnect()` / paused container or proxy) during publish -> outbox buffers safely -> Redis reconnects -> deliveries complete.
- **Acceptance Criteria & Evidence:** Full `npm run lint && npm run typecheck && npm run build && npm test && npm run test:integration && npm run test:e2e` passes with zero skipped assertions; demo script runs end-to-end cleanly.

---

### Phase 7: User Authentication, Tenant Membership & Self-Service API Keys (Post-MVP Extension)
- **Objective & Scope:** Add user signup/login (`scrypt` password hashing, HS256 JWT access tokens, rotating stateful refresh tokens), multi-tenant `TenantMembership` (`OWNER | ADMIN | MEMBER`), self-service API key management, IP-based auth rate limiting, and env-gated CORS support per [ADR-006](file:///c:/Users/Ritesh/Downloads/teast/RelayForge/docs/decisions/006-user-authentication-and-tenant-membership.md).
- **Files to Create / Modify:**
  - `prisma/schema.prisma`, `prisma/migrations/20261204020000_user_auth/migration.sql`
  - `src/config/env.ts`, `.env.example`, `.env`, `src/infrastructure/logging/logger.ts`
  - `src/services/password.ts`, `src/services/jwt.ts`
  - `src/modules/auth/` (`auth.schema.ts`, `auth.repository.ts`, `auth.service.ts`, `auth.controller.ts`, `auth.routes.ts`)
  - `src/api/middleware/auth.ts` (unified API key + JWT + `X-Tenant-Id` verification), `src/api/middleware/rate-limit.ts` (IP auth limiter), `src/api/middleware/cors.ts`
  - `src/api/app.ts`, `src/api/docs/openapi.ts`
- **Tests:**
  - Unit: `auth-crypto.test.ts` (scrypt hashing/verification, JWT signing/expiry/`alg:none` rejection, Zod auth schemas).
  - Integration: `auth.test.ts` (signup, duplicate email `409`, login, wrong password `401`, refresh rotation + reuse detection, logout, `/me`, JWT access to `/endpoints` & `/events`, cross-tenant `X-Tenant-Id` rejection, self-service API key create/list/revoke, IP rate limit).

---

## 3. Testing Strategy

### 3.1 Tooling & Test Determinism
- **Runner:** `Vitest` + `Supertest` (fast TypeScript native execution, built-in fake timers `vi.useFakeTimers()`, clean workspace/project separation for `unit`, `integration`, and `e2e`).
- **Fast Deterministic Retry Settings:** Integration and E2E tests override retry config via env/DI (`RETRY_BASE_DELAY_MS=50`, `RETRY_MAX_DELAY_MS=250`, `RETRY_JITTER_MAX_MS=20`, `DEFAULT_MAX_ATTEMPTS=4`, `REQUEST_TIMEOUT_MS=500`, `OUTBOX_POLL_INTERVAL_MS=50`) so full 4-to-6-attempt retry and dead-letter lifecycles complete in **< 2 seconds** without flaky wall-clock waits.
- **Isolated Test State:** Integration/E2E suites use a dedicated test database/Redis DB index (or clean table truncation `TRUNCATE ... CASCADE` + `queue.obliterate({ force: true })` in `beforeEach`).

### 3.2 Test Coverage Matrix

| Layer | Target Scope | Dependencies | Command |
| :--- | :--- | :--- | :--- |
| **Unit** | Retry math/jitter, failure classification, HMAC sign/verify, SSRF IP/DNS validator, idempotency hash comparison, state transitions, env guard | None (pure functions + mocked DNS/clock) | `npm test` |
| **Integration** | Express routes + Zod + Auth + Prisma + PostgreSQL + BullMQ/Redis + Worker + Lease Reaper + Flaky Receiver | Real PostgreSQL & Redis (Docker Compose) | `npm run test:integration` |
| **E2E** | Multi-process API + Worker + Flaky Receiver: temporary failure recovery, dead-letter + replay, timeout recovery, worker/API restarts, Redis interruption & outbox recovery | Real PostgreSQL, Redis & child processes | `npm run test:e2e` |

---

## 4. Open Questions & Recommended Defaults (For Review)

Before beginning Phase 1, please confirm or adjust the following architectural defaults:

1. **Tenant Provisioning Mechanism for MVP:**
   - *Recommendation:* Provide a CLI/seed script (`scripts/create-tenant.ts` / `npm run db:seed`) plus an optional `ADMIN_API_KEY`-protected `POST /api/v1/admin/tenants` route (disabled unless `ADMIN_API_KEY` is configured). No self-serve public signup UI in MVP.
2. **Event-to-Endpoint Routing in MVP:**
   - *Recommendation:* Deliver every published event to **all `ACTIVE` endpoints** belonging to the tenant (per README Section 7). Event-type subscription filtering (`subscribedEvents`) will be deferred to the stretch phase unless you want an `eventTypes: string[]` filter column included in Phase 1.
3. **Replay Eligibility for `DELIVERED` Events:**
   - *Recommendation:* Allow `POST /api/v1/deliveries/:id/replay` only for `DEAD_LETTERED` and `CANCELLED` deliveries (when the endpoint is `ACTIVE`), returning `409 Conflict` for `PENDING`, `PROCESSING`, `RETRYING`, and `DELIVERED`. Should operators also be allowed to force-replay `DELIVERED` deliveries?
4. **Redirect Policy on Outbound Webhooks:**
   - *Recommendation:* Strictly disallow following HTTP `3xx` redirects (`maxRedirections: 0`) and mark them `HTTP_REDIRECT_BLOCKED` (`NON_RETRYABLE_FAILURE`) to prevent SSRF redirect bypasses.
5. **Authentication Header Format:**
   - *Recommendation:* Standardize on `Authorization: Bearer <api_key>` for all `/api/v1/*` tenant endpoints.
