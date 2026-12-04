import type { PrismaClient, Tenant } from "@prisma/client";
import { generateApiKey } from "../../services/signature.js";
import { generateId } from "../../shared/ids.js";

export interface CreatedTenantWithKey {
  tenant: Tenant;
  apiKeyId: string;
  keyPrefix: string;
  rawApiKey: string;
}

export class TenantRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createTenantWithApiKey(
    name: string,
    keyName = "default"
  ): Promise<CreatedTenantWithKey> {
    const tenantId = generateId("ten");
    const apiKeyId = generateId("key");
    const { rawKey, keyPrefix, keyHash } = generateApiKey();

    const tenant = await this.prisma.$transaction(async (tx) => {
      const createdTenant = await tx.tenant.create({
        data: {
          id: tenantId,
          name
        }
      });

      await tx.apiKey.create({
        data: {
          id: apiKeyId,
          tenantId,
          name: keyName,
          keyPrefix,
          keyHash
        }
      });

      return createdTenant;
    });

    return {
      tenant,
      apiKeyId,
      keyPrefix,
      rawApiKey: rawKey
    };
  }
}
