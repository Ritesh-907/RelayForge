import type { PrismaClient } from "@prisma/client";
import type { NextFunction, Request, Response } from "express";

const httpRequestCounts = new Map<string, number>();

export function recordHttpMetric(
  method: string,
  route: string,
  statusCode: number
): void {
  const key = `${method}|${route}|${statusCode}`;
  httpRequestCounts.set(key, (httpRequestCounts.get(key) ?? 0) + 1);
}

export function httpMetricsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.on("finish", () => {
    const routePath =
      typeof req.route?.path === "string"
        ? `${req.baseUrl}${req.route.path}`
        : req.path;
    recordHttpMetric(req.method, routePath, res.statusCode);
  });
  next();
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export async function renderPrometheusMetrics(
  prisma: PrismaClient
): Promise<string> {
  const [deliveriesByStatus, attemptsByOutcome, endpointsByState, unpublishedOutbox] =
    await Promise.all([
      prisma.delivery.groupBy({
        by: ["status"],
        _count: { _all: true }
      }),
      prisma.deliveryAttempt.groupBy({
        by: ["outcome"],
        _count: { _all: true }
      }),
      prisma.endpoint.groupBy({
        by: ["status", "circuitState"],
        _count: { _all: true }
      }),
      prisma.outboxEvent.count({
        where: { publishedAt: null }
      })
    ]);

  const lines: string[] = [
    "# HELP relayforge_process_uptime_seconds API process uptime in seconds",
    "# TYPE relayforge_process_uptime_seconds gauge",
    `relayforge_process_uptime_seconds ${process.uptime().toFixed(2)}`,
    "",
    "# HELP relayforge_outbox_unpublished Number of unpublished outbox events waiting for dispatch",
    "# TYPE relayforge_outbox_unpublished gauge",
    `relayforge_outbox_unpublished ${unpublishedOutbox}`,
    "",
    "# HELP relayforge_deliveries_total Total deliveries grouped by current status",
    "# TYPE relayforge_deliveries_total gauge"
  ];

  for (const row of deliveriesByStatus) {
    lines.push(
      `relayforge_deliveries_total{status="${escapeLabel(row.status)}"} ${row._count._all}`
    );
  }

  lines.push(
    "",
    "# HELP relayforge_delivery_attempts_total Total delivery attempts grouped by outcome",
    "# TYPE relayforge_delivery_attempts_total counter"
  );
  for (const row of attemptsByOutcome) {
    lines.push(
      `relayforge_delivery_attempts_total{outcome="${escapeLabel(row.outcome)}"} ${row._count._all}`
    );
  }

  lines.push(
    "",
    "# HELP relayforge_endpoints_total Total endpoints grouped by status and circuit_state",
    "# TYPE relayforge_endpoints_total gauge"
  );
  for (const row of endpointsByState) {
    lines.push(
      `relayforge_endpoints_total{status="${escapeLabel(row.status)}",circuit_state="${escapeLabel(row.circuitState)}"} ${row._count._all}`
    );
  }

  lines.push(
    "",
    "# HELP relayforge_http_requests_total Total HTTP requests handled by this API process",
    "# TYPE relayforge_http_requests_total counter"
  );
  for (const [key, count] of httpRequestCounts.entries()) {
    const [method, route, statusCode] = key.split("|") as [string, string, string];
    lines.push(
      `relayforge_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status_code="${escapeLabel(statusCode)}"} ${count}`
    );
  }

  return `${lines.join("\n")}\n`;
}
