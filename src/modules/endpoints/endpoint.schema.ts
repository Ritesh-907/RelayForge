import { z } from "zod";

export const endpointStatusEnum = z.enum([
  "ACTIVE",
  "PAUSED",
  "DISABLED",
  "ARCHIVED"
]);

export const editableEndpointStatusEnum = z.enum([
  "ACTIVE",
  "PAUSED",
  "DISABLED"
]);

const eventTypeFilterItem = z
  .string()
  .trim()
  .regex(
    /^(\*|[a-zA-Z0-9._-]+(\.\*)?)$/,
    "Each eventType pattern must be '*', exact event name, or 'prefix.*'"
  )
  .max(128);

export const createEndpointSchema = z.object({
  url: z.string().trim().min(1).max(2048),
  description: z.string().trim().max(500).optional(),
  eventTypes: z.array(eventTypeFilterItem).max(50).optional(),
  maxAttempts: z.number().int().min(1).max(15).optional(),
  timeoutMs: z.number().int().min(1000).max(30000).optional(),
  rateLimitPerSec: z.number().int().min(1).max(1000).optional(),
  autoDisableThreshold: z.number().int().min(1).max(1000).optional()
});

export const updateEndpointSchema = z
  .object({
    url: z.string().trim().min(1).max(2048).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    status: editableEndpointStatusEnum.optional(),
    eventTypes: z.array(eventTypeFilterItem).max(50).optional(),
    maxAttempts: z.number().int().min(1).max(15).nullable().optional(),
    timeoutMs: z.number().int().min(1000).max(30000).nullable().optional(),
    rateLimitPerSec: z.number().int().min(1).max(1000).nullable().optional(),
    autoDisableThreshold: z.number().int().min(1).max(1000).nullable().optional()
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one updatable field must be provided"
  });

export const listEndpointsQuerySchema = z.object({
  status: endpointStatusEnum.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().trim().min(1).max(64).optional()
});

export const rotateSecretSchema = z.object({
  gracePeriodHours: z.number().int().min(1).max(168).optional()
});

export type CreateEndpointInput = z.infer<typeof createEndpointSchema>;
export type UpdateEndpointInput = z.infer<typeof updateEndpointSchema>;
export type ListEndpointsQuery = z.infer<typeof listEndpointsQuerySchema>;
export type RotateSecretInput = z.infer<typeof rotateSecretSchema>;
