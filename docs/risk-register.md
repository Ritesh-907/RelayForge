# RelayForge Security & Reliability Risk Register

> **Status:** Proposed for Review (Pre-Implementation)

This register identifies high-priority security, reliability, data consistency, and operational risks across RelayForge's ingestion, outbox dispatch, queueing, and outbound HTTP delivery lifecycle, along with concrete engineering mitigations and verification requirements.

---

## 1. Security Risks

| ID | Risk | Likelihood | Impact | Mitigation Strategy | Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **SEC-01** | **SSRF via internal/cloud metadata URLs** (e.g., `169.254.169.254`, `127.0.0.1`, `10.0.0.0/8`, `::ffff:127.0.0.1`) | High | Critical | Validate scheme (`http`/`https` only), reject embedded credentials, reject localhost/internal hostnames, parse and block all private/loopback/link-local/CGNAT/multicast/reserved IPv4 & IPv6 (including IPv4-mapped IPv6) ranges using `ipaddr.js` at **both** endpoint registration and delivery execution. | Unit tests for IPv4, IPv6, IPv4-mapped IPv6, decimal/hex IP literals; integration test ensuring `SECURITY_BLOCKED` dead-letter. |
| **SEC-02** | **DNS Rebinding (TOCTOU)** — domain resolves to public IP at check time, then `127.0.0.1` at HTTP connect time | Medium | Critical | Use `undici.Agent` custom `connect.lookup` hook to resolve DNS once, validate every returned IP against blocked CIDRs, and pin the validated IP directly to the TCP socket connection. | Unit test mocking `dns.lookup` returning private IPs or mixed public+private IPs; verify connection never occurs. |
| **SEC-03** | **SSRF via HTTP 3xx Redirects** — public endpoint returns `302 Location: http://169.254.169.254/latest/meta-data` | Medium | High | Disable automatic redirect following (`maxRedirections: 0` in `undici.request`). Classify `3xx` responses as `HTTP_REDIRECT_BLOCKED` (`NON_RETRYABLE_FAILURE`). | Integration test with mock server returning `302` to localhost; assert RelayForge does not follow and dead-letters cleanly. |
| **SEC-04** | **Dev SSRF Bypass Leaking into Production** | Low | Critical | Startup configuration validation (`src/config/env.ts`) throws a fatal error and refuses to boot if `NODE_ENV === 'production'` and `ALLOW_PRIVATE_WEBHOOK_TARGETS === 'true'`. | Unit test for env config validator rejecting `production` + `ALLOW_PRIVATE_WEBHOOK_TARGETS=true`. |
| **SEC-05** | **Cross-Tenant Data Exposure (IDOR)** | Medium | Critical | Denormalize `tenantId` onto `Endpoint`, `Event`, `Delivery`, and `DeliveryAttempt`; require `tenantId` in every repository query; return `404` on foreign tenant resource access. | Integration tests with Tenant A and Tenant B verifying read/update/delete/replay isolation across all routes. |
| **SEC-06** | **Endpoint Signing Secret Leakage** (logs, API responses, DB dump) | Medium | High | Encrypt endpoint secrets at rest with AES-256-GCM (`ENCRYPTION_KEY`); return plaintext only on `POST /endpoints` and `POST /rotate-secret`; configure Pino `redact` for `authorization`, `secret`, `apiKey`, `encryptedSecret`. | API tests asserting `secret` is absent on `GET`/`PATCH`; log inspection test ensuring secrets never appear in logs. |
| **SEC-07** | **Webhook Signature Forgery / Timing Side-Channel / Replay** | Medium | High | Sign `timestamp + "." + exactSerializedBody` using HMAC-SHA256; document `crypto.timingSafeEqual` verification and 300s timestamp window; support overlapping secret rotation (`v1=new,v1=old`). | Unit tests for signature generation, verification, tampered body rejection, expired timestamp rejection, and rotation overlap. |
| **SEC-08** | **API Abuse / Payload Memory Exhaustion / Slowloris Destination** | High | Medium | Express `express.json({ limit })` cap (`256KB`), Redis-backed per-tenant API rate limiting, outbound request timeouts (`10s`), and `64KB` hard stream read cap (truncating `responseBodySnippet` at `1024` bytes). | API tests for `413 Payload Too Large` and `429 Rate Limit`; worker test against slow/giant-body receiver. |

---

## 2. Reliability & Data Consistency Risks

| ID | Risk | Likelihood | Impact | Mitigation Strategy | Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **REL-01** | **DB Commit / Redis Enqueue Split-Brain** (API or worker crashes after PG commit before BullMQ enqueue) | High | High | **Transactional Outbox (`outbox_events`):** Events, Deliveries, and OutboxEvents commit in one PG transaction; `OutboxDispatcher` polls `FOR UPDATE SKIP LOCKED` and marks `publishedAt` only after BullMQ enqueue succeeds. | E2E test simulating Redis outage during publish/retry and dispatcher crash recovery. |
| **REL-02** | **Duplicate BullMQ Job Execution** (at-least-once queue semantics or outbox crash before `publishedAt` update) | High | Medium | Deterministic BullMQ `jobId` (`dlv:${id}:g${gen}:a${att}`) deduplicates in Redis, **plus** atomic PG conditional claim `WHERE id=$1 AND generation=$2 AND attempt_count=$3 AND status IN ('PENDING','RETRYING')` ensures only one worker proceeds. | Integration test enqueueing duplicate jobs for the same delivery and asserting exactly 1 HTTP request and 1 `DeliveryAttempt`. |
| **REL-03** | **Worker Crash (`SIGKILL`/OOM) While `status = 'PROCESSING'`** | Medium | High | `StaleLeaseReaper` runs every 30s, finds `PROCESSING` rows where `lockedAt < NOW() - leaseTimeoutMs`, records a `WORKER_INTERRUPTED` attempt, and transitions to `RETRYING` (with `OutboxEvent`) or `DEAD_LETTERED`. | E2E test simulating stale `PROCESSING` lock (or killing worker mid-flight) and verifying recovery. |
| **REL-04** | **PostgreSQL & BullMQ Retry State Drift** | Medium | High | PostgreSQL owns `attemptCount`, `maxAttempts`, `nextAttemptAt`, and `status`. BullMQ runs with `attempts: 1`; each retry schedules a fresh delayed job via `OutboxEvent` (`scheduledFor = nextAttemptAt`). | Integration test verifying `Delivery` state and `DeliveryAttempt` sequence match retry policy across restarts. |
| **REL-05** | **JSON Key Reordering Breaking HMAC Verification on Retries/Replays** | Medium | Medium | Store `Event.serializedPayload` (`TEXT`) once at ingestion time; workers send and sign those exact UTF-8 bytes rather than re-serializing `JSONB`. | Unit/integration test verifying identical byte payload and valid HMAC across initial delivery, retry, and manual replay. |
| **REL-06** | **Destination Timeout After Processing (False Failure / Duplicate Delivery)** | High | Medium | Inherent to HTTP at-least-once delivery. Mitigated by documenting receiver idempotency via `X-RelayForge-Event-Id` / `X-RelayForge-Delivery-Id` and providing configurable per-endpoint `timeoutMs`. | Documented explicitly in `docs/architecture.md` and `docs/api.md`; tested via slow-response flaky receiver mode. |
| **REL-07** | **Concurrent Replay Race Condition** (two operators click Replay simultaneously) | Low | Medium | Atomic SQL update `WHERE id=$1 AND tenant_id=$2 AND status IN ('DEAD_LETTERED','CANCELLED')` inside a transaction; second caller receives `409 Conflict`. | Integration test issuing parallel `POST /deliveries/:id/replay` requests and asserting one `202` and one `409`. |
| **REL-08** | **Redis Memory Growth / Job Backlog Retention** | Medium | Medium | Configure BullMQ `removeOnComplete` (e.g., keep last 1000 or 24h) and `removeOnFail` bounds; PostgreSQL remains the durable audit store for all deliveries and attempts. | Load/configuration check in `src/queue/queues.ts`. |

---

## 3. Operational Risks

| ID | Risk | Likelihood | Impact | Mitigation Strategy | Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OPS-01** | **Unbounded `Retry-After` Header Stalling Deliveries** (malicious endpoint returns `Retry-After: 99999999`) | Low | Medium | Clamp parsed `Retry-After` values to `[0, MAX_RETRY_AFTER_MS]` (default 5 minutes). | Unit test for `Retry-After` integer and HTTP-date parsing + upper-bound clamping. |
| **OPS-02** | **Ungraceful Shutdown Dropping In-Flight Attempts** | Medium | Medium | Implement `SIGINT`/`SIGTERM` handlers in both `api` and `worker` processes to pause intake, drain active HTTP requests/DB transactions within `SHUTDOWN_TIMEOUT_MS`, and close connections cleanly. | E2E test sending `SIGTERM` to worker during delivery and confirming clean exit/recovery. |
| **OPS-03** | **Outbox Table Growth Over Time** | Medium | Low | Partial index (`WHERE published_at IS NULL`) keeps active polling fast regardless of historical row count; document periodic cleanup/archival of published outbox rows older than 7 days. | Verified via `EXPLAIN` on outbox poll query in integration tests / docs. |
