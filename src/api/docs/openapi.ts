import { Router } from "express";

export const openApiSpec = {
  openapi: "3.1.0",
  info: {
    title: "RelayForge Webhook Delivery API",
    version: "1.0.0",
    description:
      "Multi-tenant, at-least-once webhook delivery platform with transactional outbox dispatch, exponential backoff with jitter, HMAC-SHA256 signing, SSRF protection, dead-lettering, and manual replay."
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "Tenant-scoped API key (rf_live_...)"
      }
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        properties: {
          error: {
            type: "object",
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              requestId: { type: "string" },
              details: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    message: { type: "string" }
                  }
                }
              }
            }
          }
        }
      },
      Endpoint: {
        type: "object",
        properties: {
          id: { type: "string" },
          url: { type: "string", format: "uri" },
          description: { type: "string", nullable: true },
          status: {
            type: "string",
            enum: ["ACTIVE", "PAUSED", "DISABLED", "ARCHIVED"]
          },
          maxAttempts: { type: "integer" },
          timeoutMs: { type: "integer" },
          activeSecretVersion: { type: "integer" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" }
        }
      }
    }
  },
  paths: {
    "/health": {
      get: {
        summary: "Liveness probe",
        responses: { "200": { description: "Service is alive" } }
      }
    },
    "/ready": {
      get: {
        summary: "Readiness probe (PostgreSQL & Redis)",
        responses: {
          "200": { description: "Dependencies healthy" },
          "503": { description: "Dependency unavailable" }
        }
      }
    },
    "/metrics": {
      get: {
        summary: "Prometheus metrics endpoint",
        responses: {
          "200": { description: "Prometheus text exposition metrics" }
        }
      }
    },
    "/api/v1/auth/signup": {
      post: {
        summary: "Register user and create default tenant workspace",
        responses: {
          "201": { description: "User registered and tokens issued" },
          "409": { description: "Email already registered" }
        }
      }
    },
    "/api/v1/auth/login": {
      post: {
        summary: "Authenticate user with email and password",
        responses: {
          "200": { description: "Authenticated with access and refresh tokens" },
          "401": { description: "Invalid credentials" }
        }
      }
    },
    "/api/v1/auth/refresh": {
      post: {
        summary: "Rotate refresh token and issue new access token",
        responses: { "200": { description: "Tokens rotated" } }
      }
    },
    "/api/v1/auth/logout": {
      post: {
        summary: "Revoke refresh token",
        responses: { "200": { description: "Logged out" } }
      }
    },
    "/api/v1/auth/me": {
      get: {
        summary: "Get current user and tenant memberships",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "User profile" } }
      }
    },
    "/api/v1/auth/api-keys": {
      post: {
        summary: "Create tenant API key (OWNER/ADMIN)",
        security: [{ bearerAuth: [] }],
        responses: { "201": { description: "API key created" } }
      },
      get: {
        summary: "List tenant API keys",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "API keys metadata" } }
      }
    },
    "/api/v1/admin/tenants": {
      post: {
        summary: "Provision tenant and initial API key (requires X-Admin-Key when enabled)",
        responses: {
          "201": { description: "Tenant created" },
          "401": { description: "Invalid X-Admin-Key" },
          "403": { description: "Admin API disabled" }
        }
      }
    },
    "/api/v1/endpoints": {
      post: {
        summary: "Register webhook endpoint",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: {
                  url: { type: "string", format: "uri" },
                  description: { type: "string" },
                  maxAttempts: { type: "integer", minimum: 1, maximum: 15 },
                  timeoutMs: { type: "integer", minimum: 1000, maximum: 30000 }
                }
              }
            }
          }
        },
        responses: {
          "201": { description: "Endpoint created (plaintext secret returned once)" },
          "422": { description: "Validation or SSRF rejection" }
        }
      },
      get: {
        summary: "List tenant endpoints",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "status", in: "query", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer" } },
          { name: "cursor", in: "query", schema: { type: "string" } }
        ],
        responses: { "200": { description: "Paginated endpoints" } }
      }
    },
    "/api/v1/endpoints/{id}": {
      get: {
        summary: "Get endpoint by ID",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: {
          "200": { description: "Endpoint detail" },
          "404": { description: "Not found" }
        }
      },
      patch: {
        summary: "Update endpoint",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: { "200": { description: "Updated endpoint" } }
      },
      delete: {
        summary: "Archive endpoint and cancel pending deliveries",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: { "200": { description: "Archived endpoint" } }
      }
    },
    "/api/v1/endpoints/{id}/rotate-secret": {
      post: {
        summary: "Rotate endpoint signing secret with overlap grace window",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: { "200": { description: "New secret returned once" } }
      }
    },
    "/api/v1/events": {
      post: {
        summary: "Publish event for asynchronous delivery",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: false,
            schema: { type: "string" }
          }
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["eventType", "payload"],
                properties: {
                  eventType: { type: "string" },
                  payload: { type: "object" },
                  idempotencyKey: { type: "string" }
                }
              }
            }
          }
        },
        responses: {
          "202": { description: "Event accepted and queued via outbox" },
          "200": { description: "Idempotent duplicate accepted" },
          "409": { description: "Idempotency key payload mismatch" }
        }
      }
    },
    "/api/v1/events/{id}": {
      get: {
        summary: "Get event and delivery summaries",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: {
          "200": { description: "Event detail" },
          "404": { description: "Not found" }
        }
      }
    },
    "/api/v1/deliveries": {
      get: {
        summary: "List deliveries",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "status", in: "query", schema: { type: "string" } },
          { name: "endpointId", in: "query", schema: { type: "string" } },
          { name: "eventId", in: "query", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer" } },
          { name: "cursor", in: "query", schema: { type: "string" } }
        ],
        responses: { "200": { description: "Paginated deliveries" } }
      }
    },
    "/api/v1/deliveries/{id}": {
      get: {
        summary: "Get delivery and attempt history",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: {
          "200": { description: "Delivery detail with attempts" },
          "404": { description: "Not found" }
        }
      }
    },
    "/api/v1/deliveries/{id}/replay": {
      post: {
        summary: "Replay dead-lettered or cancelled delivery",
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } }
        ],
        responses: {
          "202": { description: "Delivery re-queued under incremented generation" },
          "409": { description: "Delivery not eligible or endpoint not active" }
        }
      }
    }
  }
} as const;

const SWAGGER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>RelayForge API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({ url: "/api/openapi.json", dom_id: "#swagger-ui" });
  </script>
</body>
</html>`;

export function createDocsRouter(): Router {
  const router = Router();

  router.get("/api/openapi.json", (_req, res) => {
    res.status(200).json(openApiSpec);
  });

  router.get("/api/docs", (_req, res) => {
    res.status(200).type("text/html").send(SWAGGER_HTML);
  });

  return router;
}
