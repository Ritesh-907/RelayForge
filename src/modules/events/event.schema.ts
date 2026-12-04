import { z } from "zod";

export const EVENT_TYPE_REGEX = /^[a-zA-Z0-9._-]{1,128}$/;

export const publishEventSchema = z.object({
  eventType: z
    .string()
    .trim()
    .regex(
      EVENT_TYPE_REGEX,
      "eventType must be 1-128 characters containing letters, digits, '.', '_', or '-'"
    ),
  payload: z
    .record(z.string(), z.unknown())
    .refine(
      (obj) => obj !== null && typeof obj === "object" && !Array.isArray(obj),
      { message: "payload must be a JSON object" }
    ),
  idempotencyKey: z.string().trim().min(1).max(255).optional()
});

export type PublishEventInput = z.infer<typeof publishEventSchema>;
