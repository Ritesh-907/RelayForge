# ADR-005: Atomic Delivery Claiming, Lease Recovery, and Tenant Isolation

- **Status:** Accepted (Proposed for Review)
- **Date:** 2026-12-04
- **Context:** README Sections 6, 8, and 12 require preventing concurrent workers from claiming the same delivery, handling duplicate BullMQ deliveries, recovering from worker crashes, and strictly isolating tenant data.

## Decisions

### 1. Atomic Compare-and-Swap Delivery Claim
Before executing any outbound HTTP request, the worker executes an atomic SQL update (via Prisma `$queryRaw` / `updateMany`):
```sql
UPDATE deliveries
SET status = 'PROCESSING',
    locked_at = NOW(),
    locked_by = $workerId,
    updated_at = NOW()
WHERE id = $deliveryId
  AND generation = $generation
  AND attempt_count = $expectedAttemptCount
  AND status IN ('PENDING', 'RETRYING')
RETURNING *;
```
If 0 rows are returned, the job is stale, already claimed by another worker, already completed, or cancelled—the worker logs a debug trace and completes the BullMQ job without sending an HTTP request.

### 2. Stale Lease Reaper for Crashed Workers (`SIGKILL` / OOM)
If a worker crashes mid-request after claiming `status = 'PROCESSING'`, `locked_at` remains set:
- A periodic `StaleLeaseReaper` (every 30s) searches for `status = 'PROCESSING' AND locked_at < NOW() - leaseTimeoutMs` (where `leaseTimeoutMs = maxRequestTimeoutMs + 30_000`).
- Inside a transaction per stuck row, it records a `DeliveryAttempt` with `outcome = 'WORKER_INTERRUPTED'` and transitions the delivery to `RETRYING` (plus `OutboxEvent`) if `attemptNumber < maxAttempts`, or `DEAD_LETTERED` if exhausted—guaranteeing poison deliveries cannot crash-loop infinitely.

### 3. Defense-in-Depth Tenant Isolation
- `tenantId` is denormalized onto `endpoints`, `events`, `deliveries`, and `delivery_attempts`.
- All repository methods require `tenantId: string` as an explicit first parameter (no un-scoped `findUnique({ where: { id } })` in API handlers).
- Cross-tenant resource access returns `404 Not Found` (avoiding resource-ID enumeration leaks).

## Consequences
- **Positive:** Guarantees at most one worker executes any `(deliveryId, generation, attemptCount)` transition, even under Redis duplicate job delivery or multi-worker concurrency.
- **Positive:** Denormalized `tenantId` avoids multi-table joins on `GET /api/v1/deliveries` and prevents accidental cross-tenant leaks in future queries.
- **Negative / Trade-off:** Minor storage redundancy for `tenantId` on child tables, which is worthwhile for query speed and security isolation.
