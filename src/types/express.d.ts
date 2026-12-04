import type { MembershipRole } from "@prisma/client";
import "express";

declare module "express-serve-static-core" {
  interface Request {
    requestId?: string;
    tenantId?: string;
    apiKeyId?: string;
    userId?: string;
    membershipRole?: MembershipRole;
  }
}

export {};
