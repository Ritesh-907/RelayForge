import type { Request, Response } from "express";
import { requireTenantId } from "../../api/middleware/auth.js";
import { listDeliveriesQuerySchema } from "./delivery.schema.js";
import type { DeliveryService } from "./delivery.service.js";

export class DeliveryController {
  constructor(private readonly service: DeliveryService) {}

  list = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const query = listDeliveriesQuerySchema.parse(req.query);
    const result = await this.service.listDeliveries(tenantId, query);
    res.status(200).json(result);
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const deliveryId = String(req.params.id ?? "");
    const delivery = await this.service.getDelivery(tenantId, deliveryId);
    res.status(200).json({ data: delivery });
  };

  replay = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const deliveryId = String(req.params.id ?? "");
    const replayed = await this.service.replayDelivery(tenantId, deliveryId);
    res.status(202).json({ data: replayed });
  };
}
