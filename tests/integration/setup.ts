import { getPrisma, disconnectPrisma } from "../../src/infrastructure/database/prisma.js";
import { disconnectRedis } from "../../src/infrastructure/redis/client.js";
import { resetEnvCacheForTesting } from "../../src/config/env.js";

export function configureTestEnv(): void {
  process.env.NODE_ENV = "test";
  process.env.LOG_LEVEL = "silent";
  process.env.DATABASE_URL ??=
    "postgresql://relayforge:relayforge@localhost:5433/relayforge?schema=public";
  process.env.REDIS_URL ??= "redis://localhost:6380";
  process.env.ENCRYPTION_KEY ??=
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS ??= "false";
  resetEnvCacheForTesting();
}

export async function resetDatabase(): Promise<void> {
  const prisma = getPrisma();
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE outbox_events, delivery_attempts, deliveries, events, endpoint_secrets, endpoints, api_keys, refresh_tokens, tenant_memberships, users, tenants CASCADE`
  );
}

export async function teardownConnections(): Promise<void> {
  await Promise.allSettled([disconnectPrisma(), disconnectRedis()]);
}
