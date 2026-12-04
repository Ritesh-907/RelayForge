import type { CircuitState, PrismaClient } from "@prisma/client";

export type CircuitClaimDecision =
  | { action: "allow" }
  | { action: "probe" }
  | { action: "defer"; deferUntil: Date };

export interface EndpointCircuitSnapshot {
  id: string;
  circuitState: CircuitState;
  circuitOpenUntil: Date | null;
}

/**
 * Evaluates an endpoint's circuit breaker state when a worker is about to
 * dispatch a request. Transitions an expired `OPEN` circuit atomically to
 * `HALF_OPEN` for a single probe request.
 */
export async function evaluateCircuitOnClaim(
  prisma: PrismaClient,
  endpoint: EndpointCircuitSnapshot,
  now = new Date()
): Promise<CircuitClaimDecision> {
  if (endpoint.circuitState === "CLOSED") {
    return { action: "allow" };
  }

  if (endpoint.circuitState === "HALF_OPEN") {
    // Another probe is currently in flight; briefly defer concurrent jobs
    return {
      action: "defer",
      deferUntil: new Date(now.getTime() + 1000)
    };
  }

  // circuitState === "OPEN"
  if (endpoint.circuitOpenUntil && endpoint.circuitOpenUntil > now) {
    return {
      action: "defer",
      deferUntil: endpoint.circuitOpenUntil
    };
  }

  // Cooldown elapsed: atomically transition OPEN -> HALF_OPEN for one probe
  const probed = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE endpoints
    SET circuit_state = 'HALF_OPEN',
        updated_at = NOW()
    WHERE id = ${endpoint.id}
      AND circuit_state = 'OPEN'
    RETURNING id
  `;

  if (probed.length > 0) {
    return { action: "probe" };
  }

  return {
    action: "defer",
    deferUntil: new Date(now.getTime() + 1000)
  };
}

/**
 * Resets endpoint failure counters and closes the circuit on a 2xx delivery.
 */
export async function recordEndpointDeliverySuccess(
  prisma: PrismaClient,
  endpointId: string
): Promise<void> {
  await prisma.endpoint.updateMany({
    where: {
      id: endpointId,
      OR: [
        { consecutiveFailures: { gt: 0 } },
        { circuitState: { not: "CLOSED" } }
      ]
    },
    data: {
      consecutiveFailures: 0,
      circuitState: "CLOSED",
      circuitOpenedAt: null,
      circuitOpenUntil: null
    }
  });
}

export interface EndpointFailurePolicy {
  failureThreshold: number;
  cooldownMs: number;
  autoDisableThreshold: number | null;
  now?: Date;
}

export interface EndpointFailureUpdateResult {
  consecutiveFailures: number;
  circuitState: CircuitState;
  autoDisabled: boolean;
}

/**
 * Atomically increments consecutive failures on an endpoint and opens its
 * circuit (or auto-disables the endpoint) when thresholds are crossed.
 */
export async function recordEndpointDeliveryFailure(
  prisma: PrismaClient,
  endpointId: string,
  policy: EndpointFailurePolicy
): Promise<EndpointFailureUpdateResult | null> {
  const now = policy.now ?? new Date();
  const openUntil = new Date(now.getTime() + policy.cooldownMs);

  const rows = await prisma.$queryRaw<
    Array<{
      consecutive_failures: number;
      circuit_state: CircuitState;
      status: string;
    }>
  >`
    UPDATE endpoints
    SET consecutive_failures = consecutive_failures + 1,
        circuit_state = CASE
          WHEN circuit_state = 'HALF_OPEN'
            OR (consecutive_failures + 1) >= ${policy.failureThreshold}
          THEN 'OPEN'::"CircuitState"
          ELSE circuit_state
        END,
        circuit_opened_at = CASE
          WHEN circuit_state = 'HALF_OPEN'
            OR (consecutive_failures + 1) >= ${policy.failureThreshold}
          THEN COALESCE(circuit_opened_at, ${now})
          ELSE circuit_opened_at
        END,
        circuit_open_until = CASE
          WHEN circuit_state = 'HALF_OPEN'
            OR (consecutive_failures + 1) >= ${policy.failureThreshold}
          THEN ${openUntil}
          ELSE circuit_open_until
        END,
        status = CASE
          WHEN ${policy.autoDisableThreshold}::int IS NOT NULL
            AND (consecutive_failures + 1) >= ${policy.autoDisableThreshold}::int
            AND status = 'ACTIVE'
          THEN 'DISABLED'::"EndpointStatus"
          ELSE status
        END,
        updated_at = NOW()
    WHERE id = ${endpointId}
    RETURNING consecutive_failures, circuit_state, status
  `;

  const updated = rows[0];
  if (!updated) return null;

  return {
    consecutiveFailures: updated.consecutive_failures,
    circuitState: updated.circuit_state,
    autoDisabled: updated.status === "DISABLED"
  };
}
