import { disconnectPrisma, getPrisma } from "../src/infrastructure/database/prisma.js";
import { TenantRepository } from "../src/modules/tenants/tenant.repository.js";

async function main(): Promise<void> {
  const prisma = getPrisma();
  const repo = new TenantRepository(prisma);

  const existing = await prisma.tenant.findFirst({
    where: { name: "Demo Merchant" }
  });

  if (existing) {
    console.log(`Seed tenant already exists: ${existing.id} (${existing.name})`);
    return;
  }

  const created = await repo.createTenantWithApiKey(
    "Demo Merchant",
    "local-dev-key"
  );

  console.log("Created seed tenant:");
  console.log(`  Tenant ID : ${created.tenant.id}`);
  console.log(`  Name      : ${created.tenant.name}`);
  console.log(`  Key Prefix: ${created.keyPrefix}`);
  console.log(`  API Key   : ${created.rawApiKey}`);
}

void main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exitCode = 1;
  })
  .finally(() => disconnectPrisma());
