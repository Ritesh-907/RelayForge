import { z } from "zod";

const booleanString = z
  .enum(["true", "false"])
  .default("false")
  .transform((val) => val === "true");

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(500).default(15000),

    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    REDIS_URL: z.string().min(1, "REDIS_URL is required"),

    ENCRYPTION_KEY: z
      .string()
      .regex(
        /^[0-9a-fA-F]{64}$/,
        "ENCRYPTION_KEY must be a 64-character hex string (32 bytes)"
      ),

    ADMIN_API_KEY: z.string().min(16).optional(),

    ALLOW_PRIVATE_WEBHOOK_TARGETS: booleanString,

    DEFAULT_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
    DEFAULT_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(10000),
    MAX_EVENT_PAYLOAD_BYTES: z.coerce.number().int().min(1024).default(262144),
    SECRET_ROTATION_GRACE_HOURS: z.coerce.number().int().min(1).max(168).default(24),

    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(10).max(10000).default(250),
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
    WORKER_LOCK_DURATION_MS: z.coerce.number().int().min(1000).default(30000),
    WORKER_STALLED_INTERVAL_MS: z.coerce.number().int().min(500).default(30000),

    RETRY_BASE_DELAY_MS: z.coerce.number().int().min(10).default(2000),
    RETRY_MULTIPLIER: z.coerce.number().min(1).default(2),
    RETRY_MAX_DELAY_MS: z.coerce.number().int().min(10).default(300000),
    RETRY_JITTER_MAX_MS: z.coerce.number().int().min(0).default(1000),
    MAX_RETRY_AFTER_MS: z.coerce.number().int().min(0).default(300000),
    LEASE_REAPER_INTERVAL_MS: z.coerce.number().int().min(100).default(30000),
    LEASE_GRACE_MS: z.coerce.number().int().min(100).default(30000),

    RATE_LIMIT_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((val) => val === "true"),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(100).default(60000),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).default(600),
    RATE_LIMIT_EVENT_MAX_REQUESTS: z.coerce.number().int().min(1).default(6000),

    CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(5),
    CIRCUIT_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(100).default(60000),

    JWT_SECRET: z
      .string()
      .min(32, "JWT_SECRET must be at least 32 characters")
      .default("relayforge-dev-jwt-secret-change-in-production-32chars"),
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(900),
    JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    AUTH_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).default(20),
    CORS_ALLOWED_ORIGINS: z
      .string()
      .default("")
      .transform((val) =>
        val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      )
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === "production" && data.ALLOW_PRIVATE_WEBHOOK_TARGETS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ALLOW_PRIVATE_WEBHOOK_TARGETS"],
        message:
          "ALLOW_PRIVATE_WEBHOOK_TARGETS cannot be enabled when NODE_ENV=production"
      });
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

/**
 * Validates raw environment variables into a typed configuration object.
 * Fails fast on missing secrets or unsafe production overrides.
 */
export function parseEnv(rawEnv: Record<string, string | undefined>): AppConfig {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((i) => `${i.path.join(".") || "env"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }
  return parsed.data;
}

let cachedEnv: AppConfig | null = null;

export function getEnv(): AppConfig {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

export function resetEnvCacheForTesting(): void {
  cachedEnv = null;
}
