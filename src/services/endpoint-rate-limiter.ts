import type { Redis } from "ioredis";
import { getLogger } from "../infrastructure/logging/logger.js";

const ENDPOINT_RL_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], 2)
end
return current
`;

export interface EndpointRateLimitCheck {
  allowed: boolean;
  delayMs: number;
}

/**
 * Redis-backed per-endpoint 1-second outbound rate limiter for workers.
 */
export class EndpointRateLimiter {
  constructor(private readonly redis: Redis) {}

  async checkAndConsume(
    endpointId: string,
    rateLimitPerSec: number | null,
    nowMs = Date.now()
  ): Promise<EndpointRateLimitCheck> {
    if (rateLimitPerSec === null || rateLimitPerSec <= 0) {
      return { allowed: true, delayMs: 0 };
    }

    const epochSec = Math.floor(nowMs / 1000);
    const key = `ep_rl:${endpointId}:${epochSec}`;

    try {
      if (this.redis.status === "wait") {
        await this.redis.connect();
      }
      const count = Number(await this.redis.eval(ENDPOINT_RL_LUA, 1, key));
      if (count <= rateLimitPerSec) {
        return { allowed: true, delayMs: 0 };
      }

      // Defer until the start of the next 1-second window (+ small jitter)
      const msIntoSecond = nowMs % 1000;
      const delayMs = Math.max(50, 1000 - msIntoSecond + 25);
      return { allowed: false, delayMs };
    } catch (err) {
      getLogger().warn(
        { err, endpointId },
        "Endpoint rate limiter Redis check failed; failing open"
      );
      return { allowed: true, delayMs: 0 };
    }
  }
}
