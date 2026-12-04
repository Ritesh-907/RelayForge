import { z } from "zod";

export const deliveryStatusEnum = z.enum([
  "PENDING",
  "PROCESSING",
  "RETRYING",
  "DELIVERED",
  "DEAD_LETTERED",
  "CANCELLED"
]);

export const listDeliveriesQuerySchema = z.object({
  status: deliveryStatusEnum.optional(),
  endpointId: z.string().trim().min(1).max(64).optional(),
  eventId: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().trim().min(1).max(64).optional()
});

export type ListDeliveriesQuery = z.infer<typeof listDeliveriesQuerySchema>;
