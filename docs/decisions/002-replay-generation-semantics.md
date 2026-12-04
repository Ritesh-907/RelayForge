# ADR-002: Replay Semantics via Delivery Generations

- **Status:** Accepted (Proposed for Review)
- **Date:** 2026-12-04
- **Context:** README Section 6 requires deciding whether manual replay creates a new `Delivery` record or a new delivery generation, while preserving attempt history.

## Context & Problem
When a delivery reaches `DEAD_LETTERED` (or `CANCELLED` due to endpoint pause/disable and later re-enabled), an authorized operator can call `POST /api/v1/deliveries/:id/replay`. We must preserve all prior `DeliveryAttempt` records, prevent concurrent double-replays, and keep APIs predictable.

## Decision
Use a **Delivery Generation** model on the existing `Delivery` record:
- `Delivery` has `generation: Int @default(1)` and `attemptCount: Int @default(0)` (representing attempts in the current generation).
- `DeliveryAttempt` stores `(deliveryId, generation, attemptNumber)` with `UNIQUE (delivery_id, generation, attempt_number)`.
- Replaying a delivery executes an atomic conditional update:
  ```sql
  UPDATE deliveries
  SET status = 'PENDING',
      generation = generation + 1,
      attempt_count = 0,
      next_attempt_at = NOW(),
      locked_at = NULL,
      locked_by = NULL,
      last_http_status = NULL,
      last_error_code = NULL,
      last_error_message = NULL,
      dead_lettered_at = NULL,
      updated_at = NOW()
  WHERE id = $1
    AND tenant_id = $2
    AND status IN ('DEAD_LETTERED', 'CANCELLED')
  RETURNING *;
  ```
  (Verified in the same transaction that the target `Endpoint.status = 'ACTIVE'`.)
- In the same transaction, an `OutboxEvent` (`type = 'DELIVERY_REPLAY'`, `generation = newGeneration`, `expectedAttemptCount = 0`) is inserted.

## Consequences
- **Positive:** `UNIQUE (event_id, endpoint_id)` holds strictly on `deliveries`—one logical delivery per `(event, endpoint)` pair.
- **Positive:** `GET /api/v1/deliveries/:id` returns the complete, unified chronological history across Generation 1, Generation 2, etc., without needing recursive parent-pointer queries.
- **Positive:** Concurrent `POST /replay` calls are serialized by PostgreSQL row locks; the second call sees `status = 'PENDING'` and cleanly receives `409 Conflict`.
- **Positive:** `X-RelayForge-Delivery-Id` remains stable across replays for receiver correlation.
- **Negative / Trade-off:** `Delivery` top-level summary fields (`status`, `lastErrorCode`, `attemptCount`) reflect the *latest* generation, while older generations' details live in `delivery_attempts`.

## Alternatives Considered
- **Create a new `Delivery` row (`replayedFromId`):** Preserves the dead-lettered row untouched, but breaks `UNIQUE (event_id, endpoint_id)`, fragments attempt history across multiple `deliveryId`s, and requires extra logic to prevent two concurrent replay requests from spawning two active deliveries for the same dead-lettered record.
