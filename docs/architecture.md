# RelayForge Architecture & Database Design

> **Status:** Proposed for Review (Pre-Implementation)
> **Target Stack:** Node.js (v22 LTS), TypeScript, Express, PostgreSQL, Prisma, Redis, BullMQ, Undici, Zod, Pino

---

## 1. Architectural Principles

RelayForge is a multi-tenant, **at-least-once** webhook delivery platform designed to decouple event ingestion from unreliable downstream HTTP receivers.

1. **Non-blocking ingestion:** `POST /api/v1/events` validates, persists the immutable event, creates delivery rows for eligible endpoints, and writes outbox rows in a single PostgreSQL transaction—never waiting for outbound HTTP calls.
2. **PostgreSQL as the single source of truth:** Delivery status, attempt counts, replay generations, and retry schedules live in PostgreSQL. Redis/BullMQ acts strictly as a durable, low-latency work transport and delay scheduler.
3. **Transactional Outbox in the MVP:** Event-to-queue handoff uses a PostgreSQL outbox table (`outbox_events`) polled with `FOR UPDATE SKIP LOCKED`. This eliminates the dual-write failure window between PostgreSQL commits and Redis enqueues from day one.
4. **Idempotent, race-safe execution:** Workers claim deliveries via atomic compare-and-swap SQL updates keyed on `(id, generation, attemptCount, status)`. Duplicate BullMQ job executions safely no-op.
5. **Defense-in-depth security:** Tenant isolation is enforced on every query; endpoint secrets are encrypted at rest and never exposed in ordinary API responses; outbound HTTP requests pass strict SSRF validation with DNS-pinned socket connections and disabled redirects.
6. **Independent process boundaries:** The API server (plus optional or dedicated Outbox Dispatcher) and background Delivery Workers run as separate Node.js processes with independent scaling and graceful shutdown.

### Limits of At-Least-Once Delivery
RelayForge guarantees **at-least-once** delivery (barring permanent destination failure leading to `DEAD_LETTERED`), **not** exactly-once delivery. If a destination processes a request and commits side effects, then experiences a network partition or exceeds the request timeout before returning HTTP 2xx, RelayForge will classify the attempt as timed out and retry. Receivers **must** deduplicate using `X-RelayForge-Event-Id` or `X-RelayForge-Delivery-Id`.

---

## 2. Component Responsibility Breakdown

```mermaid
flowchart LR
    Client["External Publisher"] -->|"HTTPS + Bearer API Key"| API["Express API Process"]
    API -->|"Single TX: Event + Deliveries + Outbox"| PG[("PostgreSQL")]
    Dispatcher["Outbox Dispatcher"] -->|"Poll SKIP LOCKED & Mark Published"| PG
    Dispatcher -->|"Enqueue with Deterministic Job ID & Delay"| Redis[("Redis / BullMQ")]
    Redis -->|"Deliver Job"| Worker["Delivery Worker Process(es)"]
    Worker -->|"Atomic Claim / Record Attempt / Schedule Retry"| PG
    Worker -->|"SSRF-Safe Undici + HMAC-SHA256"| Dest["Customer Webhook Endpoint"]
    Reaper["Stale Lease Reaper"] -->|"Recover Stuck PROCESSING Rows"| PG
```

| Component | Process / Module | Responsibilities |
| :--- | :--- | :--- |
| **Express API** | `src/api/` | Request parsing, payload size enforcement, API key auth (`req.tenantId`), Zod validation, rate limiting, endpoint/event/delivery/replay HTTP endpoints, `/health` and `/ready` probes, OpenAPI docs. |
| **Domain Modules** | `src/modules/` | Business logic for `tenants`, `endpoints`, `events`, and `deliveries`. Enforces tenant ownership, idempotency keys, secret rotation, and replay eligibility. |
| **Outbox Dispatcher** | `src/queue/outbox-dispatcher.ts` | Polls unpublished `outbox_events` (`scheduledFor <= NOW()` or immediately enqueues delayed BullMQ jobs), pushes deterministic jobs to BullMQ, marks `publishedAt`, and backs off cleanly if Redis is unreachable. Can run inside a dedicated worker entrypoint or alongside the worker process. |
| **BullMQ Queue** | `src/queue/queues.ts` | Manages the `webhook-deliveries` queue in Redis with `attempts: 1` (retries are PostgreSQL-driven), deterministic `jobId`, and delayed scheduling. |
| **Delivery Worker** | `src/workers/delivery.worker.ts` | Consumes jobs from BullMQ, atomically claims the `Delivery` row, decrypts active endpoint secret(s), signs payload, sends HTTP request via `WebhookSender`, classifies outcome, records `DeliveryAttempt`, and updates `Delivery` + next `OutboxEvent` in one DB transaction. |
| **Stale Lease Reaper** | `src/workers/lease-reaper.ts` | Periodically (e.g., every 30s) finds `Delivery` rows stuck in `PROCESSING` past `lockedAt + leaseTimeoutMs` (caused by `SIGKILL`/OOM), records a `WORKER_INTERRUPTED` attempt, and transitions to `RETRYING` (with an `OutboxEvent`) or `DEAD_LETTERED`. |
| **Destination Validator** | `src/services/destination-validator.ts` | Validates URL syntax/schemes (`http`/`https` only), resolves DNS, blocks loopback/private/link-local/multicast/reserved/metadata CIDRs, and provides a DNS-pinning `lookup` hook for `undici` to mitigate DNS rebinding. |
| **Signature Service** | `src/services/signature.ts` | Generates cryptographically random endpoint secrets, encrypts/decrypts secrets at rest (AES-256-GCM), computes `v1=<hmac>` over `timestamp.rawBody`, and provides constant-time verification utilities. |
| **Retry Policy** | `src/services/retry-policy.ts` | Pure functions for failure classification (2xx, 408, 429 + `Retry-After`, 5xx, 4xx, network/SSRF errors) and exponential backoff with jitter. |
| **Flaky Receiver** | `tools/flaky-receiver/` | Standalone HTTP test server supporting deterministic modes (always 200, always 500, fail-first-N-then-200, 429 with `Retry-After`, slow/timeout, connection reset) and random flakiness for demos and integration/E2E tests. |

---

## 3. Process Topology & Operational Modes

1. **`api` process (`src/api/server.ts`)**: Runs Express HTTP server. Handles `/api/v1/*`, `/health`, `/ready`.
2. **`worker` process (`src/workers/index.ts`)**: Runs the BullMQ `Worker`, the `OutboxDispatcher` loop, and the `StaleLeaseReaper` interval. (Optionally, the Outbox Dispatcher can also be toggled via `ENABLE_OUTBOX_DISPATCHER=true` or run as its own process if scaled horizontally; running `FOR UPDATE SKIP LOCKED` makes multiple dispatcher instances safe simultaneously.)

### Graceful Shutdown
Both `api` and `worker` handle `SIGINT` and `SIGTERM`:
- **API:** Stop accepting new HTTP connections (`server.close()`), wait for in-flight requests up to `SHUTDOWN_TIMEOUT_MS` (default 15s), close Prisma and Redis clients, exit `0`.
- **Worker:** Stop polling outbox and pause BullMQ worker (`worker.close()`), wait for active outbound HTTP requests and DB transactions to finish, close Redis/Prisma connections, exit `0`.

---

## 4. End-to-End Data Flows

### 4.1 Event Publication & Outbox Handoff

```mermaid
sequenceDiagram
    autonumber
    participant Pub as Publisher App
    participant API as Express API
    participant DB as PostgreSQL
    participant Disp as Outbox Dispatcher
    participant Redis as Redis / BullMQ

    Pub->>API: POST /api/v1/events (Bearer Key, Idempotency-Key)
    API->>API: Auth tenant + Zod validate payload & size
    API->>DB: BEGIN TX
    alt Idempotency key already exists for tenant
        DB-->>API: Existing Event + Delivery summary
        API-->>Pub: 200 OK (idempotent replay)
    else New event
        API->>DB: INSERT Event (immutable serializedPayload)
        API->>DB: SELECT ACTIVE Endpoints for tenant
        API->>DB: INSERT Delivery rows (status=PENDING, gen=1)
        API->>DB: INSERT OutboxEvent rows (DELIVERY_INITIAL)
        DB-->>API: COMMIT
        API-->>Pub: 202 Accepted { eventId, deliveryCount }
    end

    loop Every 250ms (or backoff on empty/error)
        Disp->>DB: BEGIN TX: SELECT ... FROM outbox_events WHERE published_at IS NULL FOR UPDATE SKIP LOCKED LIMIT 50
        Disp->>Redis: queue.addBulk(jobs with deterministic jobId & delay)
        Disp->>DB: UPDATE outbox_events SET published_at = NOW()
        Disp->>DB: COMMIT
    end
```

### 4.2 Delivery Execution, Retry, and Dead-Lettering

```mermaid
sequenceDiagram
    autonumber
    participant Redis as Redis / BullMQ
    participant W as Delivery Worker
    participant DB as PostgreSQL
    participant Dest as Customer Endpoint

    Redis->>W: Job { deliveryId, generation, expectedAttemptCount }
    W->>DB: Atomic UPDATE deliveries SET status='PROCESSING', locked_at=NOW() WHERE id=$1 AND generation=$2 AND attempt_count=$3 AND status IN ('PENDING','RETRYING')
    alt 0 rows updated (duplicate job or already claimed/cancelled)
        W-->>Redis: Ack job (no-op)
    else Claimed
        W->>DB: Load Event, Endpoint, active EndpointSecrets
        W->>W: SSRF check + DNS pin + Sign (timestamp.rawBody)
        W->>Dest: POST (Undici, manual redirect, timeout, size limit)
        alt HTTP 2xx
            W->>DB: TX: INSERT DeliveryAttempt(SUCCEEDED) + UPDATE Delivery(DELIVERED)
        else Retryable failure & nextAttemptNumber < maxAttempts
            W->>W: Compute delay (exp backoff + jitter, honor Retry-After for 429)
            W->>DB: TX: INSERT DeliveryAttempt(RETRYABLE_FAILURE) + UPDATE Delivery(RETRYING, nextAttemptAt) + INSERT OutboxEvent(DELIVERY_RETRY, scheduledFor=nextAttemptAt)
        else Non-retryable failure OR attemptNumber >= maxAttempts
            W->>DB: TX: INSERT DeliveryAttempt(NON_RETRYABLE_FAILURE/SECURITY_BLOCKED) + UPDATE Delivery(DEAD_LETTERED)
        end
        W-->>Redis: Ack job
    end
```

### 4.3 Delivery State Machine

```mermaid
stateDiagram-v2
    [*] --> PENDING: Event published (gen=1)
    PENDING --> PROCESSING: Worker atomic claim
    PROCESSING --> DELIVERED: HTTP 2xx
    PROCESSING --> RETRYING: Retryable failure & attempt < maxAttempts
    RETRYING --> PROCESSING: Delayed job claimed by worker
    PROCESSING --> DEAD_LETTERED: Non-retryable failure OR attempt >= maxAttempts
    PROCESSING --> RETRYING: Lease expired (Stale Reaper) & attempt < maxAttempts
    PROCESSING --> DEAD_LETTERED: Lease expired & attempt >= maxAttempts
    PENDING --> CANCELLED: Endpoint archived/disabled before attempt
    RETRYING --> CANCELLED: Endpoint archived/disabled before retry
    DEAD_LETTERED --> PENDING: Manual replay (gen + 1, attemptCount = 0)
    CANCELLED --> PENDING: Manual replay if endpoint ACTIVE (gen + 1, attemptCount = 0)
```

---

## 5. Failure Classification & Retry Policy

### 1-Based Attempt Numbering Convention
- `Delivery.attemptCount` starts at `0` (meaning 0 completed attempts so far) for a given `generation`.
- When a worker executes an attempt, `attemptNumber = delivery.attemptCount + 1` (so the first attempt is `attemptNumber = 1`, dispatched immediately with `delay = 0`).
- After attempt `attemptNumber` fails, if it is retryable and `attemptNumber < delivery.maxAttempts` (default `6`), the delay before attempt `attemptNumber + 1` is computed as:

```text
exponentialDelay = min(baseDelayMs * (multiplier ^ (attemptNumber - 1)), maxDelayMs)
jitteredDelay    = exponentialDelay + randomInt(0, jitterMaxMs)
```

With default configuration (`baseDelayMs = 2000`, `multiplier = 2`, `maxDelayMs = 300000`, `jitterMaxMs = 1000`, `maxAttempts = 6`):
- Attempt 1: immediate (`0ms`)
- Failure 1 → Attempt 2: `2s` + `[0..1s)`
- Failure 2 → Attempt 3: `4s` + `[0..1s)`
- Failure 3 → Attempt 4: `8s` + `[0..1s)`
- Failure 4 → Attempt 5: `16s` + `[0..1s)`
- Failure 5 → Attempt 6: `32s` + `[0..1s)`
- Failure 6 → `attemptNumber (6) >= maxAttempts (6)` → `DEAD_LETTERED`

For **HTTP 429** with a `Retry-After` header (integer seconds or HTTP-date):
```text
parsedRetryAfterMs = clamp(parseRetryAfter(header), 0, maxRetryAfterMs) // default cap: 300000ms
finalDelayMs       = max(jitteredDelay, parsedRetryAfterMs)
```

### Failure Classification Matrix

| Condition | Classification | Retryable? | Error Code Recorded |
| :--- | :--- | :--- | :--- |
| HTTP `200..299` | `SUCCEEDED` | No (Terminal Success) | `null` |
| HTTP `408` (Request Timeout) | `RETRYABLE_FAILURE` | Yes | `HTTP_408` |
| HTTP `429` (Too Many Requests) | `RETRYABLE_FAILURE` | Yes (honor `Retry-After`) | `HTTP_429` |
| HTTP `500..599` | `RETRYABLE_FAILURE` | Yes | `HTTP_5XX` |
| HTTP `300..399` (Redirects blocked) | `NON_RETRYABLE_FAILURE` | No (unless configured) | `HTTP_REDIRECT_BLOCKED` |
| HTTP `400..407, 409..428, 431..499` | `NON_RETRYABLE_FAILURE` | No | `HTTP_4XX` |
| Network / DNS / Socket / Timeout (`ETIMEDOUT`, `ECONNREFUSED`, `ECONNRESET`, `UND_ERR_*`) | `RETRYABLE_FAILURE` | Yes | Mapped socket/error code |
| SSRF / Private IP / Disallowed Scheme | `SECURITY_BLOCKED` | No (Immediate Dead-Letter) | `SSRF_BLOCKED` |
| Endpoint not `ACTIVE` at claim time | Cancelled | No | Transitions to `CANCELLED` |

---

## 6. Database Design & Schema Proposal

### 6.1 Entity-Relationship Diagram

```mermaid
erDiagram
    TENANT ||--o{ API_KEY : "authenticates via"
    TENANT ||--o{ ENDPOINT : "owns"
    TENANT ||--o{ EVENT : "publishes"
    ENDPOINT ||--o{ ENDPOINT_SECRET : "rotates"
    EVENT ||--o{ DELIVERY : "fans out to"
    ENDPOINT ||--o{ DELIVERY : "receives"
    DELIVERY ||--o{ DELIVERY_ATTEMPT : "records"
    DELIVERY ||--o{ OUTBOX_EVENT : "queues via"

    TENANT {
        string id PK
        string name
        datetime createdAt
        datetime updatedAt
    }
    API_KEY {
        string id PK
        string tenantId FK
        string name
        string keyPrefix
        string keyHash UK
        datetime lastUsedAt
        datetime revokedAt
        datetime createdAt
    }
    ENDPOINT {
        string id PK
        string tenantId FK
        string url
        string description
        enum status
        int maxAttempts
        int timeoutMs
        datetime archivedAt
        datetime createdAt
        datetime updatedAt
    }
    ENDPOINT_SECRET {
        string id PK
        string endpointId FK
        string encryptedSecret
        int version
        boolean isPrimary
        datetime expiresAt
        datetime revokedAt
        datetime createdAt
    }
    EVENT {
        string id PK
        string tenantId FK
        string eventType
        jsonb payload
        text serializedPayload
        string idempotencyKey
        datetime createdAt
    }
    DELIVERY {
        string id PK
        string tenantId FK
        string eventId FK
        string endpointId FK
        enum status
        int generation
        int attemptCount
        int maxAttempts
        datetime nextAttemptAt
        datetime lockedAt
        string lockedBy
        int lastHttpStatus
        string lastErrorCode
        string lastErrorMessage
        datetime deliveredAt
        datetime deadLetteredAt
        datetime createdAt
        datetime updatedAt
    }
    DELIVERY_ATTEMPT {
        string id PK
        string tenantId FK
        string deliveryId FK
        int generation
        int attemptNumber
        datetime startedAt
        datetime finishedAt
        int durationMs
        int httpStatus
        string responseBodySnippet
        string errorCode
        string errorMessage
        enum outcome
    }
    OUTBOX_EVENT {
        string id PK
        string deliveryId FK
        enum type
        int generation
        int expectedAttemptCount
        datetime scheduledFor
        datetime publishedAt
        int dispatchAttempts
        string lastDispatchError
        datetime createdAt
    }
```

### 6.2 Key Schema Decisions & Constraints

1. **Prefixed ULID Primary Keys (`VARCHAR(64)`):** Application-generated prefixed ULIDs (`ten_`, `key_`, `end_`, `sec_`, `evt_`, `dlv_`, `att_`, `obx_`) provide time-ordered B-tree locality, URL safety, and clear log/header traceability (e.g., `evt_01J...`, `dlv_01J...`).
2. **Exact Payload Immutability (`Event.serializedPayload`):** `Event` has no `updatedAt` and is never mutated. `payload` (`JSONB`) enables structured inspection, while `serializedPayload` (`TEXT`) stores the exact UTF-8 JSON bytes serialized at ingestion so every retry and replay computes identical HMAC signatures regardless of JSONB key reordering.
3. **Tenant Isolation Everywhere:** `tenantId` is present on `Endpoint`, `Event`, `Delivery`, and `DeliveryAttempt` with composite indexes starting with `tenantId`. Every service-layer read/write includes `tenantId` in the `WHERE` clause.
4. **Idempotency Uniqueness:** `UNIQUE (tenant_id, idempotency_key)` on `events`. PostgreSQL treats `NULL` values as distinct, allowing unlimited events without an `idempotencyKey` while guaranteeing atomic deduplication when a key is supplied.
5. **Replay Generation Model (ADR-002):** Replaying a `DEAD_LETTERED` (or eligible `CANCELLED`) delivery increments `Delivery.generation`, resets `attemptCount = 0`, sets `status = 'PENDING'`, and keeps `UNIQUE (event_id, endpoint_id)`. `DeliveryAttempt` carries `(deliveryId, generation, attemptNumber)` with `UNIQUE (delivery_id, generation, attempt_number)`, preserving complete historical attempts across all replay generations.
6. **Outbox Partial Index (Raw Migration SQL):** Prisma schema defines `OutboxEvent`, and the generated migration includes a partial index for fast polling:
   ```sql
   CREATE INDEX idx_outbox_events_unpublished
     ON outbox_events (created_at ASC)
     WHERE published_at IS NULL;
   ```
7. **Endpoint Soft-Archiving & Retention:** Deleting an endpoint via `DELETE /api/v1/endpoints/:id` sets `status = 'ARCHIVED'` and `archivedAt = NOW()`, cancelling pending/retrying deliveries rather than cascade-deleting historical `Delivery` and `DeliveryAttempt` audit records. `DeliveryAttempt.responseBodySnippet` is truncated to **1,024 bytes** and strips non-printable control characters.

### 6.3 MVP Event-to-Endpoint Routing
In the MVP, publishing an event creates one `Delivery` record for **every endpoint owned by the tenant whose `status = 'ACTIVE'`**. If the tenant has zero `ACTIVE` endpoints, the `Event` is still durably persisted and `202 Accepted` is returned with `deliveryCount: 0` (documented explicitly; event-type subscription filtering is deferred to a post-MVP phase).

---

## 7. Security Architecture

### 7.1 Platform Authentication & Tenant Authorization
- **API Keys (`Authorization: Bearer rf_live_<prefix>_<random>`):**
  - Generated with 32 bytes of CSPRNG entropy (`crypto.randomBytes`).
  - Only `keyPrefix` (first 12 chars) and `keyHash = SHA-256(fullKey)` are stored in `api_keys`.
  - Middleware verifies the key hash in constant time / DB lookup, checks `revokedAt IS NULL`, and sets `req.tenantId`.
- **HMAC is NOT platform authentication:** Outbound webhook signatures authenticate RelayForge to customer receivers; API Keys authenticate publishers/operators to RelayForge.

### 7.2 Endpoint Secret Storage & Zero-Downtime Rotation
- **Encryption at Rest:** Secrets (`whsec_<32-byte-base64url>`) are encrypted using **AES-256-GCM** with a 32-byte master `ENCRYPTION_KEY` from environment configuration (`iv:authTag:ciphertext` stored in `endpoint_secrets.encrypted_secret`).
- **Plaintext Visibility:** Returned **only** in the `201 Created` response of `POST /api/v1/endpoints` and the `200 OK` response of `POST /api/v1/endpoints/:id/rotate-secret`. Never returned in `GET` endpoints or logged.
- **Overlapping Rotation:** Rotating a secret creates a new `EndpointSecret` (`isPrimary = true`, `version + 1`) and marks the previous primary secret `isPrimary = false` with `expiresAt = NOW() + SECRET_ROTATION_GRACE_HOURS` (default 24h). Until `expiresAt`, RelayForge signs outbound requests with **all non-revoked, unexpired secrets** (`v1=<sig_new>,v1=<sig_old>`), preventing in-flight delivery failures during customer rollouts.

### 7.3 Canonical Webhook Signature Format & Verification

Outbound headers sent on every delivery attempt:
```http
Content-Type: application/json; charset=utf-8
User-Agent: RelayForge-Webhook/1.0
X-RelayForge-Event-Id: evt_01J...
X-RelayForge-Delivery-Id: dlv_01J...
X-RelayForge-Attempt: 1
X-RelayForge-Timestamp: 1796400000
X-RelayForge-Signature: v1=<hex-hmac-sha256>
```

**Canonical Signed String:**
```text
<unix-timestamp-seconds> + "." + <exact-utf8-raw-request-body>
```
Where `<hex-hmac-sha256>` is lowercase hex `HMAC-SHA256(secretBytes, "${timestamp}.${rawBody}")`.

**Recommended Receiver Replay Window:** Reject requests where `|nowSeconds - timestamp| > 300` (5 minutes).

**Reference Receiver Verification Example (Node.js / TypeScript):**
```ts
import crypto from "node:crypto";

export function verifyRelayForgeSignature(params: {
  rawBody: Buffer | string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string;
  toleranceSeconds?: number;
}): boolean {
  const { rawBody, timestampHeader, signatureHeader, secret, toleranceSeconds = 300 } = params;
  if (!timestampHeader || !signatureHeader) return false;

  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts)) return false;

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) return false;

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const signedPayload = `${ts}.${bodyStr}`;
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(signedPayload, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  // Header may contain multiple comma-separated v1 signatures during secret rotation
  const signatures = signatureHeader
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3));

  return signatures.some((sigHex) => {
    const actualBuf = Buffer.from(sigHex, "utf8");
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
  });
}
```

### 7.4 SSRF Defense-in-Depth Pipeline
Validating a URL string alone is insufficient due to IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`), decimal/octal IPs, HTTP 302 redirects to `169.254.169.254`, and DNS rebinding (TOCTOU).

RelayForge enforces SSRF protection at **two** stages (Endpoint registration/update AND Delivery execution):
1. **URL & Scheme Parsing:** Allow only `http:` and `https:` schemes (optionally require `https:` in production via config). Reject embedded credentials (`user:pass@host`) and malformed hosts.
2. **Literal IP & Hostname Screening:** Reject `localhost`, `*.localhost`, `*.local`, `*.internal`, and literal IPs in blocked CIDR ranges (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0/8`, `224.0.0.0/4`, `::1/128`, `fc00::/7`, `fe80::/10`, `ff00::/8`, and IPv4-mapped IPv6 equivalents).
3. **DNS Resolution + Socket-Level Pinning (Anti-Rebinding):**
   - Outbound HTTP uses `undici` with a custom `Agent` (`connect: { lookup }`).
   - Inside `lookup`, RelayForge resolves A/AAAA records via `dns.lookup(hostname, { all: true })`, validates **every** returned IP using `ipaddr.js`, and passes the validated IP directly to the TCP socket callback. This guarantees the IP checked is the exact IP connected to—preventing DNS rebinding.
4. **No Blind Redirects:** `undici.request(..., { maxRedirections: 0 })` ensures `3xx` responses are never automatically followed to internal hosts.
5. **Timeouts & Response Caps:** Strict connect/headers/body timeout (default 10s total), and response stream aborted/truncated once `1024` bytes are captured for `responseBodySnippet` (hard cap `64KB` read limit to prevent memory exhaustion).
6. **Controlled Local Development Exception:** `ALLOW_PRIVATE_WEBHOOK_TARGETS=true` (disabled by default; startup throws a fatal config error if `NODE_ENV=production` and `ALLOW_PRIVATE_WEBHOOK_TARGETS=true`) allows the local `flaky-receiver` on `127.0.0.1` / Docker network during dev and tests.

---

## 8. Observability & Health Probes

- **Structured Logging (`Pino`):** Every log line includes `service` (`api` | `worker`), `requestId` / `jobId`, `tenantId`, `eventId`, `deliveryId`, and `attemptNumber`. Pino `redact` explicitly strips `req.headers.authorization`, `*.secret`, `*.encryptedSecret`, and `*.apiKey`.
- **Liveness (`GET /health`):** Returns `200 OK` when the Express event loop is responsive (no external dependency checks).
- **Readiness (`GET /ready`):** Executes `SELECT 1` on PostgreSQL and `PING` on Redis with short timeouts (2s). Returns `200 OK` if both succeed, or `503 Service Unavailable` with component status otherwise.
