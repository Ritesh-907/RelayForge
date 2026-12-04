import type { Request, Response } from "express";
import { requireTenantId } from "../../api/middleware/auth.js";
import { publishEventSchema } from "./event.schema.js";
import type { EventService } from "./event.service.js";

export class EventController {
  constructor(private readonly service: EventService) {}

  publish = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const input = publishEventSchema.parse(req.body);
    const headerKey = req.header("idempotency-key");
    const result = await this.service.publishEvent(tenantId, input, headerKey);
    res.status(result.statusCode).json({ data: result.data });
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const eventId = String(req.params.id ?? "");
    const event = await this.service.getEvent(tenantId, eventId);
    res.status(200).json({ data: event });
  };
}
