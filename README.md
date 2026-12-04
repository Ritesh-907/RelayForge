# RelayForge

**Reliable Webhook Delivery Platform** --- a backend infrastructure
service for accepting events, delivering them to customer endpoints,
retrying failures, and providing delivery visibility and replay.

> **Project codename:** RelayForge\
> **Suggested repository name:** `relayforge`\
> **Initial goal:** Build a dependable, observable webhook delivery
> system inspired by the core ideas behind Stripe Webhooks and Svix.

------------------------------------------------------------------------

## 1. Instructions for the AI coding agent (Antigravity IDE)

You are the senior backend architect and implementation engineer for
**RelayForge**.

Your first responsibility is to inspect the existing workspace and
produce a detailed, technically sound implementation plan. **Do not
immediately generate the entire application or overwrite existing
files.**

### Required workflow

1.  Inspect the repository, existing files, package configuration,
    environment, and installed dependencies.
2.  Summarize what already exists. Do not assume the repository is
    empty.
3.  Identify missing information, risks, architectural decisions, and
    dependencies.
4.  Create an implementation plan before making substantial code
    changes.
5.  Break the plan into small, ordered phases and independently testable
    tasks.
6.  For each phase, specify:
    -   Objective and scope
    -   Files/modules to create or modify
    -   Database changes and migrations
    -   API contracts and example requests/responses
    -   Queue/worker behavior, where relevant
    -   Validation, security, failure handling, and observability
    -   Unit, integration, and end-to-end tests
    -   Acceptance criteria and completion evidence
7.  Present the plan for review before implementing it.
8.  Implement incrementally. After each phase, run relevant tests,
    linting, type checks, and builds; report results and unresolved
    issues.
9.  Keep documentation, `.env.example`, migrations, and tests
    synchronized with implementation.
10. Never claim a feature is complete unless it is implemented and
    verified.

### Engineering rules

-   Prefer clear, maintainable, modular code over unnecessary
    abstraction.
-   Use TypeScript unless the existing repository has a strong reason to
    remain JavaScript.
-   Follow secure defaults. Never commit secrets or real credentials.
-   Do not silently change established architecture or delete user code.
-   Avoid placeholder implementations for core reliability and security
    features.
-   Explain important architectural trade-offs and assumptions.
-   Do not add optional infrastructure or dependencies without
    explaining why they are needed.
-   Make changes in small, reviewable steps.

------------------------------------------------------------------------

## 2. Product overview

RelayForge is a multi-tenant webhook delivery platform.

Applications register destination endpoints and publish events.
RelayForge persists those events, creates delivery jobs, and dispatches
HTTP requests asynchronously through background workers.

If a destination is temporarily unavailable, RelayForge retries delivery
using exponential backoff with jitter. Every attempt is recorded.
Deliveries that exhaust their retry policy are moved to a dead-letter
state and can be inspected and replayed.

### Example use case

An e-commerce platform publishes a `payment.succeeded` event. RelayForge
delivers the event to the merchant's registered webhook URL.

If the merchant's server returns an error or times out:

1.  Record the failed attempt and response details.
2.  Schedule a retry according to the retry policy.
3.  Retry without blocking the event-publishing API.
4.  Stop after the configured maximum attempts.
5.  Mark the delivery as dead-lettered.
6.  Allow an authorized operator to replay it later.

### Core design principle

The event publishing API must not wait for the destination server to
respond. Persist the event and delivery intent first, then process
delivery asynchronously.

------------------------------------------------------------------------

## 3. Goals and scope

### MVP --- must implement

-   Endpoint registration and management
-   Event publishing API
-   PostgreSQL persistence
-   Redis-backed queue
-   Independent background worker process
-   HTTP webhook delivery
-   Per-attempt delivery history
-   Exponential backoff with jitter
-   Configurable retry limits
-   HMAC-SHA256 request signatures
-   Dead-letter handling
-   Manual replay
-   Flaky destination server for demonstrations
-   Automated tests and setup documentation

### Stretch goals --- implement after the MVP is stable

-   Per-endpoint rate limiting
-   Circuit breaker for repeatedly failing endpoints
-   Idempotency keys for event publishing
-   Endpoint pause, resume, and automatic disable policies
-   Worker concurrency controls
-   Basic operational dashboard or CLI
-   Metrics and structured logs
-   Multiple event subscriptions or event-type filters
-   Tenant-level authentication and authorization

### Explicitly out of scope initially

-   A polished frontend
-   Billing and subscription management
-   Complex visual workflow builders
-   Multi-region deployment
-   Exactly-once delivery guarantees

Do not expand the MVP until the core delivery lifecycle is reliable and
tested.

------------------------------------------------------------------------

## 4. Proposed technology stack

Use this stack unless repository inspection reveals a compelling reason
to change it.

  -----------------------------------------------------------------------
  Area                    Technology              Responsibility
  ----------------------- ----------------------- -----------------------
  Runtime                 Node.js                 Application runtime

  Language                TypeScript              Type safety and
                                                  maintainability

  HTTP framework          Express.js              REST API

  Database                PostgreSQL              Durable application
                                                  data

  ORM                     Prisma                  Schema, migrations,
                                                  database access

  Queue                   Redis + BullMQ          Asynchronous delivery
                                                  jobs

  HTTP client             Native `fetch` or a     Outbound webhook
                          suitable HTTP client    requests

  Validation              Zod                     Request and environment
                                                  validation

  Logging                 Pino                    Structured application
                                                  logs

  Testing                 Vitest or Jest +        Unit and API tests
                          Supertest               

  Containers              Docker Compose          Local PostgreSQL and
                                                  Redis

  API documentation       OpenAPI / Swagger       API contract
                                                  documentation
  -----------------------------------------------------------------------

Keep the API process and worker process independently runnable.

Suggested scripts:

-   `dev:api` --- start the API in development
-   `dev:worker` --- start the worker in development
-   `build` --- compile TypeScript
-   `start:api` --- start the compiled API
-   `start:worker` --- start the compiled worker
-   `test` --- run tests
-   `test:integration` --- run integration tests
-   `lint` --- run linting
-   `typecheck` --- run TypeScript checks
-   `db:migrate` --- apply database migrations
-   `db:generate` --- generate Prisma client

------------------------------------------------------------------------

## 5. High-level architecture

``` text
                  External Application
                          |
                          | Publish event
                          v
                  +---------------+
                  | Express API   |
                  +---------------+
                          |
               Persist event and delivery
                          |
                          v
                  +---------------+
                  |  PostgreSQL   |
                  +---------------+
                          |
                    Enqueue job
                          |
                          v
                  +---------------+
                  | Redis / BullMQ|
                  +---------------+
                          |
                  +-------+-------+
                  |               |
                  v               v
             +---------+     +---------+
             | Worker 1|     | Worker 2|
             +---------+     +---------+
                  |               |
                  +-------+-------+
                          |
                  Sign and send HTTP
                          |
                          v
                  Customer Endpoint
                          |
                 +--------+--------+
                 |                 |
              Success             Failure
                 |                 |
                 v                 v
            Mark delivered    Record attempt
                                   |
                            Retry with backoff
                                   |
                          Max attempts reached?
                              /         \
                            No           Yes
                            |             |
                         Retry       Dead-letter
                                          |
                                     Manual replay
```

### Important reliability requirement: database and queue consistency

Do not assume a PostgreSQL transaction and a Redis enqueue operation
form one atomic transaction.

The implementation plan must address the failure window where the event
is committed to PostgreSQL but the queue job is not created.

Prefer a **transactional outbox pattern** for robust event-to-queue
handoff:

1.  In one PostgreSQL transaction, create the event, its delivery
    records, and outbox records.
2.  A separate dispatcher reads unpublished outbox records.
3.  It enqueues jobs into BullMQ.
4.  It marks outbox records as published only after successful enqueue.
5.  Make dispatch idempotent so a crash or repeated enqueue does not
    create incorrect duplicate business deliveries.

The agent should explain whether the outbox is part of the MVP or a
planned reliability phase. Do not silently omit this failure mode.

------------------------------------------------------------------------

## 6. Core domain model

Design and document the schema before implementation. The following is a
starting point, not a mandate to copy without analysis.

### Tenant

Represents an application or customer account.

Potential fields:

-   `id`
-   `name`
-   `createdAt`
-   `updatedAt`

### Endpoint

Represents a destination URL registered by a tenant.

Potential fields:

-   `id`
-   `tenantId`
-   `url`
-   `description`
-   `secret` or securely stored secret material
-   `status` (`ACTIVE`, `PAUSED`, `DISABLED`)
-   `createdAt`
-   `updatedAt`

### Event

Represents an immutable event published by a tenant.

Potential fields:

-   `id`
-   `tenantId`
-   `eventType`
-   `payload`
-   `idempotencyKey` (nullable, unique within the appropriate tenant
    scope)
-   `createdAt`

### Delivery

Represents the delivery of one event to one endpoint.

Potential fields:

-   `id`
-   `eventId`
-   `endpointId`
-   `status` (`PENDING`, `PROCESSING`, `RETRYING`, `DELIVERED`,
    `DEAD_LETTERED`, `CANCELLED`)
-   `attemptCount`
-   `nextAttemptAt`
-   `lastHttpStatus`
-   `lastError`
-   `deliveredAt`
-   `createdAt`
-   `updatedAt`

### DeliveryAttempt

Represents one actual outbound HTTP attempt.

Potential fields:

-   `id`
-   `deliveryId`
-   `attemptNumber`
-   `startedAt`
-   `finishedAt`
-   `durationMs`
-   `httpStatus`
-   `responseBodySnippet`
-   `errorCode`
-   `errorMessage`
-   `outcome`

Avoid storing sensitive response data unnecessarily. Apply retention and
size limits.

### OutboxEvent

Represents work that must be handed from PostgreSQL to Redis.

Potential fields:

-   `id`
-   `deliveryId`
-   `type`
-   `publishedAt`
-   `createdAt`

### Schema design requirements

-   Add appropriate foreign keys and indexes.
-   Define tenant ownership and enforce it in every relevant query.
-   Decide deletion and retention policies.
-   Keep event payloads immutable after publication.
-   Preserve attempt history when a delivery is replayed.
-   Define whether replay creates a new delivery record or a new
    delivery generation; document the choice.
-   Prevent concurrent workers from incorrectly claiming the same
    delivery.
-   Use database constraints for important uniqueness guarantees.

------------------------------------------------------------------------

## 7. API design requirements

The following routes are proposed. The agent should refine
request/response contracts, authentication, status codes, pagination,
and error formats before implementation.

  Method     Route                             Purpose
  ---------- --------------------------------- ----------------------------------
  `POST`     `/api/v1/endpoints`               Register endpoint
  `GET`      `/api/v1/endpoints`               List tenant endpoints
  `GET`      `/api/v1/endpoints/:id`           Get endpoint
  `PATCH`    `/api/v1/endpoints/:id`           Update endpoint
  `DELETE`   `/api/v1/endpoints/:id`           Remove or archive endpoint
  `POST`     `/api/v1/events`                  Publish event
  `GET`      `/api/v1/events/:id`              Get event and delivery summary
  `GET`      `/api/v1/deliveries`              List deliveries
  `GET`      `/api/v1/deliveries/:id`          Get delivery and attempt history
  `POST`     `/api/v1/deliveries/:id/replay`   Replay eligible delivery
  `GET`      `/health`                         Liveness check
  `GET`      `/ready`                          Readiness check

### API behavior

-   Publishing an event should return promptly after durable persistence
    and acceptance.
-   Return an event ID and an appropriate accepted response.
-   Validate payload size and event type.
-   Require authentication for tenant-owned operations.
-   Enforce tenant isolation on every read and write.
-   Use consistent error response structures.
-   Add pagination to list endpoints.
-   Do not expose endpoint signing secrets in ordinary list or detail
    responses.
-   Define how one event is matched to one or more endpoints. For the
    initial version, delivering to all active endpoints belonging to the
    tenant is acceptable if clearly documented.

------------------------------------------------------------------------

## 8. Delivery and retry behavior

### Delivery lifecycle

``` text
PENDING
   |
   v
PROCESSING
   |
   +------ HTTP success ------> DELIVERED
   |
   +------ Retryable failure -> RETRYING
   |                              |
   |                              v
   |                         PROCESSING
   |
   +------ Attempts exhausted -> DEAD_LETTERED
```

### Retry policy

Implement configurable retry behavior.

Suggested initial defaults:

-   Maximum attempts: 6 total attempts
-   Base delay: 2 seconds
-   Exponential multiplier: 2
-   Maximum delay cap: 5 minutes
-   Jitter: randomized delay to spread retry traffic
-   Request timeout: 10 seconds

These are starting values and should be configurable.

Formula:

``` text
exponentialDelay = min(baseDelay * 2^(attemptNumber - 1), maxDelay)
jitteredDelay = exponentialDelay + random(0, jitterRange)
```

The agent must define clearly whether `attemptNumber` is zero-based or
one-based and ensure the first attempt is immediate.

### Failure classification

Define which failures are retryable.

Suggested initial policy:

-   Network errors: retry
-   Connection timeout: retry
-   HTTP 408: retry
-   HTTP 429: retry and consider `Retry-After`
-   HTTP 5xx: retry
-   Most other HTTP 4xx: do not retry by default
-   HTTP 2xx: success

Document exceptions and make the policy configurable where appropriate.

### Important queue rules

-   Avoid long-running worker sleeps for retry delays; use delayed jobs.
-   Persist the next retry time in PostgreSQL.
-   Ensure queue retry configuration and database delivery state cannot
    drift.
-   Make job processing safe when BullMQ delivers a job more than once.
-   Handle worker crashes and stalled jobs.
-   Use stable job IDs or another deduplication strategy where
    appropriate.
-   Acknowledge that a network timeout can occur after the destination
    has processed the request. Duplicate delivery is therefore possible.

------------------------------------------------------------------------

## 9. Webhook signature security

Use HMAC-SHA256 to sign the exact serialized request body.

Suggested headers:

``` http
Content-Type: application/json
X-RelayForge-Event-Id: evt_123
X-RelayForge-Delivery-Id: dlv_123
X-RelayForge-Timestamp: 1796400000
X-RelayForge-Signature: v1=<hex-signature>
```

A recommended signed message format is:

``` text
timestamp + "." + rawRequestBody
```

The agent must document the canonical signing format and provide a
verification example.

Security requirements:

-   Use cryptographically secure random endpoint secrets.
-   Never log signing secrets.
-   Compare signatures using constant-time comparison.
-   Preserve exact raw request bytes for signature generation.
-   Include a timestamp and document a replay-window recommendation.
-   Support secret rotation without unexpectedly invalidating in-flight
    deliveries.
-   Avoid leaking secrets in API responses or error messages.

------------------------------------------------------------------------

## 10. Critical security requirements

Webhook delivery creates an important server-side request forgery (SSRF)
risk. A customer may register a URL that points to internal
infrastructure.

The implementation plan must include:

-   Allow only `http` and `https` schemes.
-   Reject localhost and loopback destinations.
-   Reject private, link-local, multicast, and reserved IP ranges unless
    an explicitly controlled development exception is used.
-   Resolve DNS and validate resolved IP addresses.
-   Protect against DNS rebinding and re-check destination addresses at
    connection time where feasible.
-   Do not follow redirects blindly; redirects can bypass destination
    validation.
-   Apply outbound request timeouts and response-size limits.
-   Prevent access to cloud metadata endpoints and internal services.
-   Keep development-only exceptions disabled in production.

Also include:

-   Authentication and tenant authorization
-   Request validation and payload limits
-   Rate limiting on public APIs
-   Secure secret handling
-   Safe structured logging
-   Dependency and environment configuration hygiene
-   CORS policy only if a browser client is introduced

Do not consider HMAC alone to be sufficient platform authentication.

------------------------------------------------------------------------

## 11. Flaky test server and demonstration

Create a local test receiver that can simulate:

-   Always successful responses
-   Always HTTP 500
-   Random HTTP 500 responses
-   HTTP 429 with `Retry-After`
-   Slow responses
-   Connection resets or timeouts
-   A configurable failure count followed by success

Provide deterministic modes for automated tests. Random behavior is
useful for demonstrations but should not be the only testing mechanism.

Example demonstration:

1.  Start PostgreSQL and Redis.
2.  Start the API and worker.
3.  Start the flaky receiver.
4.  Register the receiver URL.
5.  Publish a sample `payment.succeeded` event.
6.  Make the receiver fail its first few attempts.
7.  Show each attempt, response code, and scheduled retry time.
8.  Show eventual success.
9.  Run an always-failing scenario and show dead-lettering.
10. Replay the dead-lettered delivery and show the new attempt history.

Never claim a delivery guarantee based only on a successful local demo.
Explain the limits of at-least-once delivery.

------------------------------------------------------------------------

## 12. Testing strategy

Plan tests before implementation.

### Unit tests

-   Retry delay calculation and jitter bounds
-   Failure classification
-   HMAC generation and verification
-   Idempotency-key behavior
-   URL validation and SSRF checks
-   Delivery state transitions

### Integration tests

-   Endpoint registration and persistence
-   Event publishing and outbox creation
-   Outbox dispatch to BullMQ
-   Worker delivery to a test receiver
-   Attempt history persistence
-   Retry scheduling
-   Dead-letter transition
-   Manual replay
-   Tenant isolation
-   Duplicate job processing

### End-to-end tests

-   Successful delivery
-   Temporary failure followed by success
-   Permanent failure and dead-lettering
-   Timeout and recovery
-   Rate limiting, if implemented
-   Worker restart during processing
-   API restart after event persistence
-   Redis interruption and recovery
-   Outbox recovery after dispatcher failure

Use deterministic fake timers or controlled retry settings where
practical so tests do not wait through long real delays.

------------------------------------------------------------------------

## 13. Suggested repository structure

The final structure should be based on repository inspection, but this
is a reasonable starting point:

``` text
relayforge/
├── src/
│   ├── api/
│   │   ├── routes/
│   │   ├── controllers/
│   │   ├── middleware/
│   │   └── app.ts
│   ├── modules/
│   │   ├── tenants/
│   │   ├── endpoints/
│   │   ├── events/
│   │   └── deliveries/
│   ├── queue/
│   │   ├── queues.ts
│   │   └── outbox-dispatcher.ts
│   ├── workers/
│   │   └── delivery.worker.ts
│   ├── services/
│   │   ├── webhook-sender.ts
│   │   ├── signature.ts
│   │   ├── retry-policy.ts
│   │   └── destination-validator.ts
│   ├── infrastructure/
│   │   ├── database/
│   │   ├── redis/
│   │   └── logging/
│   ├── config/
│   └── shared/
├── prisma/
│   └── schema.prisma
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
├── tools/
│   └── flaky-receiver/
├── docs/
│   ├── architecture.md
│   ├── implementation-plan.md
│   ├── api.md
│   └── decisions/
├── docker-compose.yml
├── Dockerfile
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
└── README.md
```

------------------------------------------------------------------------

## 14. Required implementation plan deliverables

Before substantial coding, create these documents:

1.  `docs/implementation-plan.md`
    -   Ordered phases, tasks, dependencies, estimates, acceptance
        criteria, and test evidence.
2.  `docs/architecture.md`
    -   Component responsibilities, data flow, queue behavior, state
        transitions, failure handling, and deployment view.
3.  `docs/api.md`
    -   Endpoint contracts, schemas, status codes, authentication,
        pagination, and example payloads.
4.  `docs/decisions/`
    -   Architecture Decision Records (ADRs) for major choices such as
        transactional outbox, replay semantics, retry ownership, and
        endpoint security.
5.  `docs/risk-register.md`
    -   Reliability, security, data consistency, and operational risks
        with mitigations.

The plan must identify unresolved decisions rather than inventing
certainty. Recommend defaults and explain their trade-offs.

------------------------------------------------------------------------

## 15. Definition of done

The MVP is complete only when all of the following are true:

-   [ ] A tenant can register and manage webhook endpoints.
-   [ ] An authenticated tenant can publish an event.
-   [ ] Event and delivery intent are durably persisted.
-   [ ] Queue dispatch survives recoverable process failures.
-   [ ] Background workers deliver requests asynchronously.
-   [ ] Each attempt is recorded with useful diagnostic information.
-   [ ] Retry timing uses exponential backoff with jitter.
-   [ ] Retryable and non-retryable failures are classified.
-   [ ] Maximum attempts lead to dead-lettering.
-   [ ] An authorized user can replay an eligible delivery.
-   [ ] HMAC signatures can be verified by a receiver.
-   [ ] SSRF protections are implemented and tested.
-   [ ] Duplicate job execution does not corrupt delivery state.
-   [ ] Tenant data is isolated.
-   [ ] Unit, integration, and end-to-end tests pass.
-   [ ] A flaky receiver demonstrates success, retries, and
    dead-lettering.
-   [ ] Setup, environment variables, migrations, and API usage are
    documented.
-   [ ] API and worker processes shut down gracefully.

------------------------------------------------------------------------

## 16. First task for Antigravity

Start by inspecting the current workspace.

Then respond with:

1.  A concise repository assessment.
2.  The proposed architecture and a component responsibility breakdown.
3.  A database schema proposal and relationship explanation.
4.  API contracts for the MVP.
5.  A phased implementation plan with dependencies.
6.  A security and reliability risk register.
7.  Testing strategy and measurable acceptance criteria.
8.  Important open questions and recommended defaults.

Create the planning documents listed in Section 14. **Do not implement
the entire project yet.** Wait for review of the plan before beginning
Phase 1.

The objective is not merely to make webhooks work in a happy-path demo.
The objective is to build a maintainable backend system that handles
failure, retries, duplicate execution, security risks, and operational
recovery deliberately.
