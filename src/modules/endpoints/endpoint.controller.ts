import type { Request, Response } from "express";
import { requireTenantId } from "../../api/middleware/auth.js";
import {
  createEndpointSchema,
  listEndpointsQuerySchema,
  rotateSecretSchema,
  updateEndpointSchema
} from "./endpoint.schema.js";
import type { EndpointService } from "./endpoint.service.js";

export class EndpointController {
  constructor(private readonly service: EndpointService) {}

  create = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const input = createEndpointSchema.parse(req.body);
    const created = await this.service.registerEndpoint(tenantId, input);
    res.status(201).json({ data: created });
  };

  list = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const query = listEndpointsQuerySchema.parse(req.query);
    const result = await this.service.listEndpoints(tenantId, query);
    res.status(200).json(result);
  };

  getById = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const endpointId = String(req.params.id ?? "");
    const endpoint = await this.service.getEndpoint(tenantId, endpointId);
    res.status(200).json({ data: endpoint });
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const endpointId = String(req.params.id ?? "");
    const input = updateEndpointSchema.parse(req.body);
    const updated = await this.service.updateEndpoint(tenantId, endpointId, input);
    res.status(200).json({ data: updated });
  };

  archive = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const endpointId = String(req.params.id ?? "");
    const archived = await this.service.archiveEndpoint(tenantId, endpointId);
    res.status(200).json({ data: archived });
  };

  rotateSecret = async (req: Request, res: Response): Promise<void> => {
    const tenantId = requireTenantId(req);
    const endpointId = String(req.params.id ?? "");
    const input = rotateSecretSchema.parse(req.body ?? {});
    const rotated = await this.service.rotateSecret(
      tenantId,
      endpointId,
      input
    );
    res.status(200).json({ data: rotated });
  };
}
