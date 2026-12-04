import { disconnectPrisma, getPrisma } from "../src/infrastructure/database/prisma.js";
import { TenantRepository } from "../src/modules/tenants/tenant.repository.js";

async function main(): Promise<void> {
  const tenantName = process.argv[2]?.trim();
  const keyName = process.argv[3]?.trim() || "default";

  if (!tenantName) {
    console.error("Usage: npm run tenant:create -- <tenant-name> [key-name]");
    process.exit(1);
  }

  const prisma = getPrisma();
  const repo = new TenantRepository(prisma);
  const created = await repo.createTenantWithApiKey(tenantName, keyName);

  console.log(
    JSON.stringify(
      {
        tenantId: created.tenant.id,
        name: created.tenant.name,
        apiKeyId: created.apiKeyId,
        keyPrefix: created.keyPrefix,
        apiKey: created.rawApiKey
      },
      null,
      2
    )
  );
}

void main()
  .catch((err) => {
    console.error("Failed to create tenant:", err);
    process.exitCode = 1;
  })
  .finally(() => disconnectPrisma());
