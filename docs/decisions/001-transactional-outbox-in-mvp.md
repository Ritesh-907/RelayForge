# ADR-001: Include Transactional Outbox Pattern in the MVP

- **Status:** Accepted (Proposed for Review)
- **Date:** 2026-12-04
- **Context:** RelayForge Section 5 highlights the dual-write consistency gap between PostgreSQL and Redis/BullMQ.

## Context & Problem
When `POST /api/v1/events` persists an `Event` and `Delivery` rows to PostgreSQL and then calls `queue.add()` on Redis:
- If the API crashes or Redis is temporarily unavailable *after* the PostgreSQL commit but *before* `queue.add()` succeeds, the event and deliveries are durably committed in PostgreSQL yet never dispatched to workers (silent data loss / stuck `PENDING` deliveries).
- Conversely, if `queue.add()` happens before PostgreSQL commits and the transaction rolls back, workers receive orphan job IDs.
- The same dual-write risk exists when a worker schedules a retry (`RETRYING` -> delayed BullMQ job) or an operator triggers a manual replay (`DEAD_LETTERED` -> `PENDING`).

## Decision
Include the **Transactional Outbox** (`outbox_events` table + `OutboxDispatcher`) in the **MVP** (Phase 3), covering initial event publication, worker-scheduled retries, and manual replays.

### Mechanism
1. In a single PostgreSQL transaction, the caller inserts/updates the `Delivery` row and inserts an `OutboxEvent` row (`deliveryId`, `type`, `generation`, `expectedAttemptCount`, `scheduledFor`).
2. `OutboxDispatcher` polls unpublished rows (`published_at IS NULL`) in batches using `SELECT ... FOR UPDATE SKIP LOCKED`.
3. For each row, it enqueues a BullMQ job with a **deterministic `jobId`**: `dlv:${deliveryId}:g${generation}:a${expectedAttemptCount}` and `delay = max(0, scheduledFor - now)`.
4. Only after BullMQ acknowledges the enqueue does the dispatcher set `published_at = NOW()`.
5. If BullMQ enqueue fails (e.g., Redis restart), the transaction rolls back or `dispatch_attempts` is incremented with backoff; the row remains `published_at IS NULL` and is retried automatically once Redis recovers.

## Consequences
- **Positive:** Zero silent lost deliveries across API crashes, worker crashes after DB commit, or Redis restarts; replays and retries enjoy the exact same durability guarantee.
- **Positive:** Deterministic BullMQ `jobId` makes repeated outbox dispatch (if dispatcher crashes *after* Redis enqueue but *before* setting `published_at`) idempotent at the queue layer as well as the worker DB-claim layer.
- **Negative / Trade-off:** Adds polling latency (default `250ms` poll interval when idle, or immediate wake-up hook in single-node dev) and one extra table + dispatcher loop (~150 LOC). This overhead is negligible compared to network webhook latency and prevents an entire class of production data-loss bugs.

## Alternatives Considered
- **Best-effort direct enqueue + periodic sweep:** Requires scanning the entire `deliveries` table for stuck `PENDING`/`RETRYING` rows and still risks delayed detection. Rejected because an explicit `outbox_events` table with a partial index (`WHERE published_at IS NULL`) is faster, cleaner, and explicitly modeled in the project domain.
