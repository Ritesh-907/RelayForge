import type { Request, Response } from "express";
import { requireTenantId, requireUserId } from "../../api/middleware/auth.js";
import {
  createApiKeySchema,
  loginSchema,
  refreshSchema,
  signupSchema
} from "./auth.schema.js";
import type { AuthService } from "./auth.service.js";

export class AuthController {
  constructor(private readonly service: AuthService) {}

  signup = async (req: Request, res: Response): Promise<void> => {
    const input = signupSchema.parse(req.body);
    const session = await this.service.signup(input);
    res.status(201).json({ data: session });
  };

  login = async (req: Request, res: Response): Promise<void> => {
    const input = loginSchema.parse(req.body);
    const session = await this.service.login(input);
    res.status(200).json({ data: session });
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    const input = refreshSchema.parse(req.body);
    const rotated = await this.service.refresh(input.refreshToken);
    res.status(200).json({ data: rotated });
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    const input = refreshSchema.parse(req.body);
    await this.service.logout(input.refreshToken);
    res.status(200).json({ data: { loggedOut: true } });
  };

  me = async (req: Request, res: Response): Promise<void> => {
    const userId = requireUserId(req);
    const tenantId = requireTenantId(req);
    const profile = await this.service.getMe(userId, tenantId);
    res.status(200).json({ data: profile });
  };

  createApiKey = async (req: Request, res: Response): Promise<void> => {
    requireUserId(req);
    const tenantId = requireTenantId(req);
    const input = createApiKeySchema.parse(req.body);
    const created = await this.service.createApiKey(
      tenantId,
      req.membershipRole,
      input
    );
    res.status(201).json({ data: created });
  };

  listApiKeys = async (req: Request, res: Response): Promise<void> => {
    requireUserId(req);
    const tenantId = requireTenantId(req);
    const keys = await this.service.listApiKeys(tenantId);
    res.status(200).json({ data: keys });
  };

  revokeApiKey = async (req: Request, res: Response): Promise<void> => {
    requireUserId(req);
    const tenantId = requireTenantId(req);
    const apiKeyId = String(req.params.id ?? "");
    const revoked = await this.service.revokeApiKey(
      tenantId,
      req.membershipRole,
      apiKeyId
    );
    res.status(200).json({ data: revoked });
  };
}
