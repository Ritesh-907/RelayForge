# ADR-003: PostgreSQL-Owned Retry Policy and Delay Scheduling

- **Status:** Accepted (Proposed for Review)
- **Date:** 2026-12-04
- **Context:** README Section 8 states: *"Ensure queue retry configuration and database delivery state cannot drift."*

## Context & Problem
BullMQ provides built-in `attempts` and `backoff` options, which store retry counts and backoff state in Redis. However:
1. RelayForge requires per-endpoint configurable `maxAttempts`, `Retry-After` header honoring on HTTP `429`, custom failure classification (retrying 408/429/5xx/network errors while dead-lettering 4xx and SSRF blocks immediately), and persisting `nextAttemptAt` in PostgreSQL.
2. If Redis evicts keys or restarts, or if a manual replay resets attempts, BullMQ's internal retry counter can drift from PostgreSQL's `Delivery.attemptCount`.

## Decision
**PostgreSQL owns all retry state, policy evaluation, and `nextAttemptAt` timestamps.**
- BullMQ jobs are always enqueued with `attempts: 1` (BullMQ does not auto-retry failed jobs at the HTTP level).
- `Delivery` snapshots `maxAttempts` at creation/replay time and tracks `attemptCount` (0-based completed attempts; outbound attempts are **1-based** `attemptNumber = attemptCount + 1`).
- On a retryable failure where `attemptNumber < maxAttempts`:
  1. `RetryPolicy` computes `delayMs` (exponential backoff + jitter, or `max(backoff, clampedRetryAfter)` for HTTP 429).
  2. In one PostgreSQL transaction, the worker inserts `DeliveryAttempt`, updates `Delivery` (`status = 'RETRYING'`, `attemptCount = attemptNumber`, `nextAttemptAt = NOW() + delayMs`), and inserts an `OutboxEvent` (`type = 'DELIVERY_RETRY'`, `expectedAttemptCount = attemptNumber`, `scheduledFor = nextAttemptAt`).
  3. `OutboxDispatcher` enqueues a **delayed BullMQ job** (`delay = max(0, scheduledFor - now)`, `jobId = dlv:${id}:g${gen}:a${attemptNumber}`).
- Workers never `sleep()` for retry delays.

## Consequences
- **Positive:** Zero state drift between PostgreSQL and Redis; `GET /api/v1/deliveries/:id` always shows the authoritative `nextAttemptAt` and `attemptCount`.
- **Positive:** Non-retryable failures (e.g., `400`, `404`, `SSRF_BLOCKED`) transition immediately to `DEAD_LETTERED` without wasting retries.
- **Positive:** Retry scheduling survives Redis outages because the retry intent is persisted in `outbox_events`.
- **Negative / Trade-off:** Slightly higher PostgreSQL write volume (1 outbox row per retry), which is minimal and easily handled by indexed batch queries.
