# RelayForge API Specification (v1)

> **Status:** Proposed for Review (Pre-Implementation)
> **Base Path:** `/api/v1` (except `/health` and `/ready`)
> **Content-Type:** `application/json`
> **Interactive Docs:** OpenAPI 3.1 spec served at `/api/docs` (Swagger UI in non-production or authenticated environments)

---

## 1. Conventions

### 1.1 Authentication
All `/api/v1/*` tenant routes accept **either**:
- A tenant-scoped Bearer API key:
  ```http
  Authorization: Bearer rf_live_01JABC_9f8e7d6c5b4a...
  ```
- Or a user JWT access token obtained via `POST /api/v1/auth/login` / `signup` (optionally paired with `X-Tenant-Id: ten_...` when a user belongs to multiple tenants):
  ```http
  Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
  ```
- Unauthenticated, expired, or invalid/revoked tokens return `401 Unauthorized`.
- Accessing a resource owned by a different tenant returns `404 Not Found` (preventing cross-tenant ID enumeration).

### 1.2 Standard Error Envelope
All `4xx` and `5xx` error responses follow a uniform structure:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "requestId": "req_01J9XYZ...",
    "details": [
      { "path": "url", "message": "Destination URL must use http or https" }
    ]
  }
}
```

Standard error codes:
- `UNAUTHORIZED` (`401`)
- `FORBIDDEN` (`403`)
- `NOT_FOUND` (`404`)
- `CONFLICT` (`409`)
- `VALIDATION_ERROR` (`400` / `422`)
- `SSRF_TARGET_REJECTED` (`422`)
- `PAYLOAD_TOO_LARGE` (`413`)
- `RATE_LIMIT_EXCEEDED` (`429`)
- `INTERNAL_ERROR` (`500`)

### 1.3 Pagination
List endpoints (`GET /api/v1/endpoints`, `GET /api/v1/deliveries`) use **keyset/cursor pagination** (stable under concurrent inserts):
- Query params:
  - `limit`: integer `1..100` (default `20`)
  - `cursor`: opaque ID cursor from previous response's `pagination.nextCursor`
- Response wrapper:
```json
{
  "data": [ ... ],
  "pagination": {
    "limit": 20,
    "hasMore": true,
    "nextCursor": "dlv_01J9XYZ..."
  }
}
```

### 1.4 Rate Limiting
Public API routes are protected by Redis-backed sliding/fixed window rate limiting per tenant (configurable; default `100 req/s` for event publishing, `60 req/s` for management APIs), emitting standard `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `Retry-After` headers on `429`.

---

## 2. Health & Readiness Endpoints

### `GET /health` (Liveness)
Unauthenticated. Verifies the Express process is alive.
- **Response `200 OK`:**
```json
{ "status": "ok", "service": "relayforge-api", "uptimeSeconds": 142.5 }
```

### `GET /ready` (Readiness)
Unauthenticated. Verifies PostgreSQL (`SELECT 1`) and Redis (`PING`) connectivity.
- **Response `200 OK`:**
```json
{
  "status": "ready",
  "checks": {
    "postgres": { "status": "up", "latencyMs": 3 },
    "redis": { "status": "up", "latencyMs": 1 }
  }
}
```
- **Response `503 Service Unavailable`:**
```json
{
  "status": "not_ready",
  "checks": {
    "postgres": { "status": "up", "latencyMs": 4 },
    "redis": { "status": "down", "error": "Connection refused" }
  }
}
```

---

## 3. Endpoints API

### `POST /api/v1/endpoints` — Register Endpoint
Creates a new webhook destination and generates its initial signing secret. **The plaintext `secret` is returned only in this response.**

- **Request Body:**
```json
{
  "url": "https://merchant.example.com/webhooks/relayforge",
  "description": "Primary order payment receiver",
  "maxAttempts": 6,
  "timeoutMs": 10000
}
```
  - `url` (required, string, valid `http`/`https` URL, max 2048 chars, must pass SSRF validation)
  - `description` (optional, string, max 500 chars)
  - `maxAttempts` (optional, int `1..15`, default `6`)
  - `timeoutMs` (optional, int `1000..30000`, default `10000`)

- **Response `201 Created`:**
```json
{
  "data": {
    "id": "end_01J9ABC...",
    "url": "https://merchant.example.com/webhooks/relayforge",
    "description": "Primary order payment receiver",
    "status": "ACTIVE",
    "maxAttempts": 6,
    "timeoutMs": 10000,
    "secret": "whsec_9k2mN8pQ4rT7vX1zC5bF3hJ6lM0nP2qR...",
    "secretVersion": 1,
    "createdAt": "2026-12-04T14:30:00.000Z",
    "updatedAt": "2026-12-04T14:30:00.000Z"
  }
}
```
- **Errors:** `400/422 VALIDATION_ERROR`, `422 SSRF_TARGET_REJECTED`, `401 UNAUTHORIZED`

### `GET /api/v1/endpoints` — List Tenant Endpoints
Lists non-archived (or filtered by status) endpoints belonging to the authenticated tenant. Never returns signing secrets.

- **Query Params:** `status` (`ACTIVE` | `PAUSED` | `DISABLED` | `ARCHIVED`), `limit`, `cursor`
- **Response `200 OK`:**
```json
{
  "data": [
    {
      "id": "end_01J9ABC...",
      "url": "https://merchant.example.com/webhooks/relayforge",
      "description": "Primary order payment receiver",
      "status": "ACTIVE",
      "maxAttempts": 6,
      "timeoutMs": 10000,
      "activeSecretVersion": 1,
      "createdAt": "2026-12-04T14:30:00.000Z",
      "updatedAt": "2026-12-04T14:30:00.000Z"
    }
  ],
  "pagination": { "limit": 20, "hasMore": false, "nextCursor": null }
}
```

### `GET /api/v1/endpoints/:id` — Get Endpoint
Returns endpoint metadata without secret material.
- **Response `200 OK`:** Single endpoint object matching list item shape.
- **Errors:** `404 NOT_FOUND`

### `PATCH /api/v1/endpoints/:id` — Update Endpoint
Updates `url`, `description`, `status` (`ACTIVE` | `PAUSED` | `DISABLED`), `maxAttempts`, or `timeoutMs`. Changing `url` re-runs full SSRF validation.
- **Request Body (partial):**
```json
{
  "status": "PAUSED",
  "description": "Paused during maintenance"
}
```
- **Response `200 OK`:** Updated endpoint object (no secret).
- **Errors:** `404 NOT_FOUND`, `422 SSRF_TARGET_REJECTED`, `409 CONFLICT` (if endpoint is `ARCHIVED`)

### `POST /api/v1/endpoints/:id/rotate-secret` — Rotate Signing Secret
Generates a new primary signing secret (`version + 1`) and sets an expiration grace window (default 24h) on the previous secret so in-flight deliveries remain verifiable.
- **Request Body (optional):**
```json
{ "gracePeriodHours": 24 }
```
- **Response `200 OK`:**
```json
{
  "data": {
    "endpointId": "end_01J9ABC...",
    "secret": "whsec_NEW_SECRET...",
    "secretVersion": 2,
    "previousSecretExpiresAt": "2026-12-05T14:30:00.000Z"
  }
}
```

### `DELETE /api/v1/endpoints/:id` — Archive Endpoint
Soft-archives the endpoint (`status = 'ARCHIVED'`, `archivedAt = NOW()`) and transitions any `PENDING` or `RETRYING` deliveries for this endpoint to `CANCELLED`, preserving historical `Delivery` and `DeliveryAttempt` records.
- **Response `200 OK`:**
```json
{
  "data": {
    "id": "end_01J9ABC...",
    "status": "ARCHIVED",
    "cancelledDeliveries": 3,
    "archivedAt": "2026-12-04T15:00:00.000Z"
  }
}
```

---

## 4. Events API

### `POST /api/v1/events` — Publish Event
Durably persists an immutable event, fans out `Delivery` rows to all `ACTIVE` endpoints of the tenant, and writes `OutboxEvent` rows in a single PostgreSQL transaction. Does **not** wait for outbound webhook delivery.

- **Headers:**
  - `Idempotency-Key` (optional, string `1..255` chars; also accepted in body as `idempotencyKey`, header takes precedence if both or conflict returns `400`)
- **Request Body:**
```json
{
  "eventType": "payment.succeeded",
  "payload": {
    "paymentId": "pay_99123",
    "amount": 4999,
    "currency": "USD"
  }
}
```
  - `eventType`: required string matching `^[a-zA-Z0-9._-]{1,128}$`
  - `payload`: required JSON object (max raw request body size: `256 KB`, configurable via `MAX_EVENT_PAYLOAD_BYTES`)
- **Response `202 Accepted` (new event):**
```json
{
  "data": {
    "id": "evt_01J9DEF...",
    "eventType": "payment.succeeded",
    "idempotencyKey": "idem_pay_99123",
    "deliveryCount": 2,
    "deliveries": [
      { "id": "dlv_01J9G01...", "endpointId": "end_01J9ABC...", "status": "PENDING" },
      { "id": "dlv_01J9G02...", "endpointId": "end_01J9XYZ...", "status": "PENDING" }
    ],
    "createdAt": "2026-12-04T14:35:00.000Z"
  }
}
```
- **Response `200 OK` (idempotent duplicate):**
  When `(tenantId, idempotencyKey)` already exists:
  - If `eventType` and canonical payload hash match, returns `200 OK` with the existing `Event` and its deliveries (`deduplicated: true`) without creating duplicate deliveries.
  - If `idempotencyKey` is reused with a *different* `eventType` or payload, returns `409 CONFLICT` (`IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`) so silent payload mismatches are caught! *(Note: Requires storing `payloadSha256` or comparing `serializedPayload`—recommended safeguard!)*

### `GET /api/v1/events/:id` — Get Event and Delivery Summary
Returns the event metadata, payload, and summary list of its deliveries for the authenticated tenant.
- **Response `200 OK`:**
```json
{
  "data": {
    "id": "evt_01J9DEF...",
    "eventType": "payment.succeeded",
    "idempotencyKey": "idem_pay_99123",
    "payload": { "paymentId": "pay_99123", "amount": 4999, "currency": "USD" },
    "createdAt": "2026-12-04T14:35:00.000Z",
    "deliveries": [
      {
        "id": "dlv_01J9G01...",
        "endpointId": "end_01J9ABC...",
        "status": "DELIVERED",
        "generation": 1,
        "attemptCount": 2,
        "deliveredAt": "2026-12-04T14:35:03.210Z"
      }
    ]
  }
}
```
- **Errors:** `404 NOT_FOUND`

---

## 5. Deliveries & Replay API

### `GET /api/v1/deliveries` — List Deliveries
Lists deliveries owned by the authenticated tenant with filtering and cursor pagination.
- **Query Params:**
  - `status`: `PENDING` | `PROCESSING` | `RETRYING` | `DELIVERED` | `DEAD_LETTERED` | `CANCELLED`
  - `endpointId`: filter by endpoint
  - `eventId`: filter by event
  - `limit`, `cursor`
- **Response `200 OK`:**
```json
{
  "data": [
    {
      "id": "dlv_01J9G01...",
      "eventId": "evt_01J9DEF...",
      "eventType": "payment.succeeded",
      "endpointId": "end_01J9ABC...",
      "status": "RETRYING",
      "generation": 1,
      "attemptCount": 2,
      "maxAttempts": 6,
      "nextAttemptAt": "2026-12-04T14:35:06.420Z",
      "lastHttpStatus": 503,
      "lastErrorCode": "HTTP_5XX",
      "lastErrorMessage": "Endpoint returned HTTP 503",
      "deliveredAt": null,
      "deadLetteredAt": null,
      "createdAt": "2026-12-04T14:35:00.000Z",
      "updatedAt": "2026-12-04T14:35:02.420Z"
    }
  ],
  "pagination": { "limit": 20, "hasMore": false, "nextCursor": null }
}
```

### `GET /api/v1/deliveries/:id` — Get Delivery & Full Attempt History
Returns the delivery details plus all `DeliveryAttempt` records ordered by `(generation ASC, attemptNumber ASC)`.
- **Response `200 OK`:**
```json
{
  "data": {
    "id": "dlv_01J9G01...",
    "eventId": "evt_01J9DEF...",
    "endpointId": "end_01J9ABC...",
    "status": "DEAD_LETTERED",
    "generation": 1,
    "attemptCount": 6,
    "maxAttempts": 6,
    "nextAttemptAt": null,
    "lastHttpStatus": 500,
    "lastErrorCode": "HTTP_5XX",
    "lastErrorMessage": "Endpoint returned HTTP 500",
    "deadLetteredAt": "2026-12-04T14:36:05.000Z",
    "attempts": [
      {
        "id": "att_01J9H01...",
        "generation": 1,
        "attemptNumber": 1,
        "startedAt": "2026-12-04T14:35:00.050Z",
        "finishedAt": "2026-12-04T14:35:00.120Z",
        "durationMs": 70,
        "httpStatus": 500,
        "responseBodySnippet": "{\"error\":\"downstream unavailable\"}",
        "errorCode": "HTTP_5XX",
        "errorMessage": "Endpoint returned HTTP 500",
        "outcome": "RETRYABLE_FAILURE"
      }
    ]
  }
}
```

### `POST /api/v1/deliveries/:id/replay` — Replay Eligible Delivery
Re-queues a `DEAD_LETTERED` (or `CANCELLED`) delivery for a new delivery generation while preserving all historical attempts.
- **Eligibility Rules:**
  1. Delivery must belong to the authenticated tenant (`404` otherwise).
  2. Delivery status must be `DEAD_LETTERED` or `CANCELLED` (`409 DELIVERY_NOT_REPLAYABLE` if `PENDING`, `PROCESSING`, `RETRYING`, or `DELIVERED`).
  3. Target endpoint must currently have `status === 'ACTIVE'` (`409 ENDPOINT_NOT_ACTIVE` if `PAUSED`, `DISABLED`, or `ARCHIVED`).
- **Response `202 Accepted`:**
```json
{
  "data": {
    "id": "dlv_01J9G01...",
    "status": "PENDING",
    "generation": 2,
    "attemptCount": 0,
    "maxAttempts": 6,
    "nextAttemptAt": "2026-12-04T15:10:00.000Z"
  }
}
```

---

## 6. User Authentication & API Key Management

### `POST /api/v1/auth/signup` — Register User & Workspace
Creates a new `User`, a default `Tenant`, an `OWNER` `TenantMembership`, and returns access + refresh tokens (`201 Created`).

- **Request Body:**
```json
{
  "email": "alice@example.com",
  "password": "correct-horse-battery-staple",
  "name": "Alice",
  "tenantName": "Acme Store"
}
```
- **Errors:** `409 CONFLICT` if email is already registered; `422 VALIDATION_ERROR` on invalid email/weak password (`< 8` chars); `429 RATE_LIMIT_EXCEEDED`.

### `POST /api/v1/auth/login` — Authenticate User
Verifies email + password and returns access + refresh tokens (`200 OK`). Optional `tenantId` selects a specific tenant membership.

### `POST /api/v1/auth/refresh` — Rotate Refresh Token
Validates `{ "refreshToken": "rf_rtk_..." }`, revokes the used refresh token, and issues a new access + refresh token pair (`200 OK`). Replaying a revoked token revokes all user sessions and returns `401`.

### `POST /api/v1/auth/logout` — Revoke Refresh Token
Revokes `{ "refreshToken": "rf_rtk_..." }` (`200 OK`).

### `GET /api/v1/auth/me` — Current User & Memberships
Requires Bearer JWT (`200 OK`). Returns `{ user, activeTenantId, memberships }`.

### `POST /api/v1/auth/api-keys`, `GET /api/v1/auth/api-keys`, `DELETE /api/v1/auth/api-keys/:id`
Requires Bearer JWT (`OWNER` or `ADMIN` role). Creates a tenant API key (returning raw key once on `201`), lists active/revoked key metadata (prefixes only), and revokes keys (`200`).
