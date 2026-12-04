/**
 * Matches an endpoint's configured `eventTypes` subscription list against
 * a published `eventType`.
 *
 * - Empty `eventTypes` (`[]`) or `["*"]` matches all events.
 * - Exact string matches (e.g. `"payment.succeeded"`).
 * - Prefix wildcard `"prefix.*"` matches `"prefix.<anything>"`.
 */
export function matchesEventSubscription(
  eventTypes: string[],
  eventType: string
): boolean {
  if (eventTypes.length === 0) {
    return true;
  }

  for (const pattern of eventTypes) {
    if (pattern === "*" || pattern === eventType) {
      return true;
    }
    if (pattern.endsWith(".*")) {
      const prefix = pattern.slice(0, -1); // keeps trailing '.'
      if (eventType.startsWith(prefix)) {
        return true;
      }
    }
  }

  return false;
}
