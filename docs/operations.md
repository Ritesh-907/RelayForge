# RelayForge Setup & Operations Guide

## 1. Prerequisites
- **Node.js** `>= 22.0.0` (verified with `v22.19.0`)
- **Docker & Docker Compose** (for local PostgreSQL 16 and Redis 7)

---

## 2. Local Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment:**
   Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
   Generate a production 32-byte `ENCRYPTION_KEY`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
   > **Note on ports:** `docker-compose.yml` maps PostgreSQL to `localhost:5433` and Redis to `localhost:6380` to avoid colliding with existing local services on `5432`/`6379`.

3. **Start PostgreSQL and Redis:**
   ```bash
   docker compose up -d --wait
   ```

4. **Generate Prisma client, apply migrations, and seed a demo tenant:**
   ```bash
   npm run db:generate
   npm run db:migrate:deploy
   npm run db:seed
   ```
   To create additional tenants:
   ```bash
   npm run tenant:create -- "Acme Corp" "prod-key"
   ```

---

## 3. Running Processes

RelayForge runs the API and background worker as **independent processes**:

- **API Server (Development / Production):**
  ```bash
  npm run dev:api
  # or compiled:
  npm run build && npm run start:api
  ```
- **Worker + Outbox Dispatcher + Lease Reaper:**
  ```bash
  npm run dev:worker
  # or compiled:
  npm run build && npm run start:worker
  ```
- **Standalone Flaky Receiver (for manual testing):**
  ```bash
  FLAKY_RECEIVER_MODE=fail_first_n FLAKY_RECEIVER_FAIL_COUNT=2 npm run flaky-receiver
  ```
- **Automated End-to-End Demo Walkthrough:**
  ```bash
  npm run demo
  ```
- **Operational CLI:**
  ```bash
  npm run cli -- stats
  npm run cli -- deliveries:list DEAD_LETTERED
  npm run cli -- deliveries:replay <deliveryId>
  npm run cli -- endpoints:pause <endpointId>
  npm run cli -- endpoints:resume <endpointId>
  ```

---

## 4. Environment Variables Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | `development \| test \| production` |
| `PORT` | `3000` | Express API listening port |
| `LOG_LEVEL` | `info` | Pino log level (`fatal..silent`) |
| `SHUTDOWN_TIMEOUT_MS` | `15000` | Graceful shutdown force-exit timeout |
| `DATABASE_URL` | *(required)* | PostgreSQL connection string |
| `REDIS_URL` | *(required)* | Redis connection string |
| `ENCRYPTION_KEY` | *(required)* | 64 hex chars (32-byte AES-256-GCM key for endpoint secrets) |
| `ALLOW_PRIVATE_WEBHOOK_TARGETS` | `false` | Dev/test SSRF override for localhost receivers (**forbidden in `production`**) |
| `DEFAULT_MAX_ATTEMPTS` | `6` | Default max delivery attempts per generation |
| `DEFAULT_TIMEOUT_MS` | `10000` | Default outbound HTTP request timeout (ms) |
| `MAX_EVENT_PAYLOAD_BYTES` | `262144` | Max JSON request size (256 KB) |
| `SECRET_ROTATION_GRACE_HOURS` | `24` | Overlap window for previous secret on rotation |
| `OUTBOX_POLL_INTERVAL_MS` | `250` | Outbox polling interval when idle |
| `OUTBOX_BATCH_SIZE` | `50` | Max outbox rows locked per batch |
| `WORKER_CONCURRENCY` | `10` | BullMQ worker concurrency |
| `WORKER_LOCK_DURATION_MS` | `30000` | BullMQ job lock duration before stall check |
| `WORKER_STALLED_INTERVAL_MS` | `30000` | BullMQ stalled-job recovery interval |
| `RETRY_BASE_DELAY_MS` | `2000` | Base exponential backoff delay |
| `RETRY_MULTIPLIER` | `2` | Exponential backoff multiplier |
| `RETRY_MAX_DELAY_MS` | `300000` | Cap on backoff delay (5 min) |
| `RETRY_JITTER_MAX_MS` | `1000` | Upper bound for additive random jitter |
| `MAX_RETRY_AFTER_MS` | `300000` | Upper clamp on `Retry-After` header |
| `LEASE_REAPER_INTERVAL_MS` | `30000` | Stale `PROCESSING` sweep interval |
| `LEASE_GRACE_MS` | `30000` | Extra grace added to `DEFAULT_TIMEOUT_MS` before reaping |
| `RATE_LIMIT_ENABLED` | `true` | Toggle per-tenant Redis rate limiting |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window (ms) |
| `RATE_LIMIT_MAX_REQUESTS` | `600` | Max management API requests per tenant per window |
| `RATE_LIMIT_EVENT_MAX_REQUESTS` | `6000` | Max event publish requests per tenant per window |

---

## 5. Verification Suite

```bash
npm run typecheck
npm run lint
npm run build
npm test               # Unit tests (no DB/Redis required)
npm run test:integration
npm run test:e2e       # Multi-process API + Worker + Flaky Receiver E2E tests
```

---

## 6. Interactive API Documentation & Metrics
- OpenAPI 3.1 JSON: `GET /api/openapi.json`
- Swagger UI: `GET /api/docs`
- Prometheus Metrics: `GET /metrics`
- Admin Tenant Provisioning (when `ADMIN_API_KEY` is configured): `POST /api/v1/admin/tenants` with `X-Admin-Key` header

---

## 7. Delivery Guarantees & Operational Caveats
RelayForge provides **at-least-once** delivery. If a destination processes a webhook and then times out or drops the TCP connection before sending an HTTP `2xx` response, RelayForge records the attempt as failed and schedules a retry. Receiving applications must perform idempotent deduplication using `X-RelayForge-Event-Id` or `X-RelayForge-Delivery-Id` and verify `X-RelayForge-Signature` + `X-RelayForge-Timestamp` before executing side effects.
