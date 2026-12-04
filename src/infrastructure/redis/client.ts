import { Redis } from "ioredis";
import { getEnv } from "../../config/env.js";
import { getLogger } from "../logging/logger.js";

let redisClient: Redis | null = null;

export function createRedisConnection(name = "relayforge"): Redis {
  const env = getEnv();
  const client = new Redis(env.REDIS_URL, {
    connectionName: name,
    maxRetriesPerRequest: null,
    enableReadyCheck: false
  });
  client.on("error", (err) => {
    getLogger().warn({ err, connectionName: name }, "Redis client error");
  });
  return client;
}

export function getRedis(): Redis {
  if (!redisClient) {
    const env = getEnv();
    redisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
      lazyConnect: true
    });
    redisClient.on("error", (err) => {
      getLogger().warn({ err }, "Redis client error");
    });
  }
  return redisClient;
}

export async function disconnectRedis(): Promise<void> {
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch {
      redisClient.disconnect();
    } finally {
      redisClient = null;
    }
  }
}
