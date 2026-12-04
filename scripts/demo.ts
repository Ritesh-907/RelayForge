import type { AddressInfo } from "node:net";
import { createApp } from "../src/api/app.js";
import { resetEnvCacheForTesting } from "../src/config/env.js";
import { disconnectPrisma, getPrisma } from "../src/infrastructure/database/prisma.js";
import { createRedisConnection, disconnectRedis } from "../src/infrastructure/redis/client.js";
import { TenantRepository } from "../src/modules/tenants/tenant.repository.js";
import { OutboxDispatcher } from "../src/queue/outbox-dispatcher.js";
import { createDeliveryQueue } from "../src/queue/queues.js";
import { DeliveryWorker } from "../src/workers/delivery.worker.js";
import { startFlakyReceiver } from "../tools/flaky-receiver/server.js";

async function waitForStatus(
  deliveryId: string,
  targetStatus: string,
  timeoutMs = 10000
): Promise<void> {
  const prisma = getPrisma();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await prisma.delivery.findUnique({ where: { id: deliveryId } });
    if (row?.status === targetStatus) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${deliveryId} -> ${targetStatus}`);
}

async function main(): Promise<void> {
  process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = "true";
  process.env.LOG_LEVEL = "warn";
  process.env.RETRY_BASE_DELAY_MS = "150";
  process.env.RETRY_MAX_DELAY_MS = "600";
  process.env.RETRY_JITTER_MAX_MS = "50";
  resetEnvCacheForTesting();

  const prisma = getPrisma();
  await prisma.$connect();

  const queueRedis = createRedisConnection("demo-queue");
  const workerRedis = createRedisConnection("demo-worker");
  const queue = createDeliveryQueue(queueRedis);

  const receiver = await startFlakyReceiver(0, {
    mode: "fail_first_n",
    failCount: 2
  });

  const app = createApp();
  const apiServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => apiServer.once("listening", () => resolve()));
  const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

  const dispatcher = new OutboxDispatcher(prisma, queue, {
    pollIntervalMs: 50,
    batchSize: 50
  });
  const worker = new DeliveryWorker(prisma, workerRedis, { concurrency: 5 });
  dispatcher.start();

  try {
    const tenantRepo = new TenantRepository(prisma);
    const { tenant, rawApiKey } = await tenantRepo.createTenantWithApiKey(
      `Demo_${Date.now()}`
    );
    console.log(`\n1. Created Tenant: ${tenant.id}`);

    const epRes = await fetch(`${apiBase}/api/v1/endpoints`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawApiKey}`
      },
      body: JSON.stringify({ url: receiver.url, maxAttempts: 4 })
    });
    const epJson = (await epRes.json()) as {
      data: { id: string; secret: string };
    };
    receiver.setConfig({
      mode: "fail_first_n",
      failCount: 2,
      verifySecret: epJson.data.secret
    });
    console.log(`2. Registered Endpoint: ${epJson.data.id} -> ${receiver.url}`);

    // Scenario A: Temporary failures followed by recovery
    const evt1Res = await fetch(`${apiBase}/api/v1/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawApiKey}`
      },
      body: JSON.stringify({
        eventType: "payment.succeeded",
        payload: { paymentId: "pay_demo_1", amount: 4999, currency: "USD" }
      })
    });
    const evt1Json = (await evt1Res.json()) as {
      data: { id: string; deliveries: Array<{ id: string }> };
    };
    const dlv1Id = evt1Json.data.deliveries[0]!.id;
    console.log(`3. Published payment.succeeded (${evt1Json.data.id}) -> delivery ${dlv1Id}`);

    await waitForStatus(dlv1Id, "DELIVERED");
    const dlv1Detail = (await (
      await fetch(`${apiBase}/api/v1/deliveries/${dlv1Id}`, {
        headers: { authorization: `Bearer ${rawApiKey}` }
      })
    ).json()) as { data: { status: string; attempts: unknown[] } };
    console.log(
      `4. Delivery 1 final status: ${dlv1Detail.data.status} after ${dlv1Detail.data.attempts.length} attempts`
    );
    console.table(dlv1Detail.data.attempts);

    // Scenario B: Always failing -> DEAD_LETTERED -> Manual Replay
    receiver.setConfig({ mode: "always_500", verifySecret: epJson.data.secret });
    const evt2Res = await fetch(`${apiBase}/api/v1/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawApiKey}`
      },
      body: JSON.stringify({
        eventType: "payment.succeeded",
        payload: { paymentId: "pay_demo_dlq", amount: 9900, currency: "USD" }
      })
    });
    const evt2Json = (await evt2Res.json()) as {
      data: { deliveries: Array<{ id: string }> };
    };
    const dlv2Id = evt2Json.data.deliveries[0]!.id;
    await waitForStatus(dlv2Id, "DEAD_LETTERED");
    console.log(`5. Delivery 2 exhausted retries -> DEAD_LETTERED (${dlv2Id})`);

    receiver.setConfig({ mode: "always_200", verifySecret: epJson.data.secret });
    await fetch(`${apiBase}/api/v1/deliveries/${dlv2Id}/replay`, {
      method: "POST",
      headers: { authorization: `Bearer ${rawApiKey}` }
    });
    await waitForStatus(dlv2Id, "DELIVERED");

    const dlv2Detail = (await (
      await fetch(`${apiBase}/api/v1/deliveries/${dlv2Id}`, {
        headers: { authorization: `Bearer ${rawApiKey}` }
      })
    ).json()) as { data: { status: string; generation: number; attempts: unknown[] } };
    console.log(
      `6. Delivery 2 replayed -> ${dlv2Detail.data.status} (generation=${dlv2Detail.data.generation}, total attempts=${dlv2Detail.data.attempts.length})`
    );
    console.table(dlv2Detail.data.attempts);
  } finally {
    await dispatcher.stop();
    await worker.close();
    await queue.close();
    await receiver.close();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await Promise.allSettled([
      queueRedis.quit(),
      workerRedis.quit(),
      disconnectPrisma(),
      disconnectRedis()
    ]);
  }
}

void main().catch((err) => {
  console.error("Demo failed:", err);
  process.exit(1);
});
