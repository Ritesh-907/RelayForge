import pino, { type Logger } from "pino";
import { getEnv } from "../../config/env.js";

let loggerInstance: Logger | null = null;

export function createLogger(service = "relayforge-api"): Logger {
  const env = getEnv();

  return pino({
    level: env.LOG_LEVEL,
    base: { service },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers['x-admin-key']",
        "*.secret",
        "*.encryptedSecret",
        "*.apiKey",
        "*.rawKey",
        "*.password",
        "*.passwordHash",
        "*.accessToken",
        "*.refreshToken"
      ],
      censor: "[REDACTED]"
    },
    transport:
      env.NODE_ENV === "development"
        ? {
            target: "pino-pretty",
            options: { colorize: true, singleLine: true }
          }
        : undefined
  });
}

export function getLogger(): Logger {
  if (!loggerInstance) {
    loggerInstance = createLogger();
  }
  return loggerInstance;
}
