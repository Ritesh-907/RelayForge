import { spawn, type ChildProcess } from "node:child_process";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";
import { getPrisma } from "../../src/infrastructure/database/prisma.js";
import { createRedisConnection } from "../../src/infrastructure/redis/client.js";
import { TenantRepository } from "../../src/modules/tenants/tenant.repository.js";
import {
  startFlakyReceiver,
  type FlakyReceiverHandle
} from "../../tools/flaky-receiver/server.js";
import {
  configureTestEnv,
  resetDatabase,
  teardownConnections
} from "../integration/setup.js";

const PROJECT_ROOT = process.cwd();
const API_ENTRY = path.join(PROJECT_ROOT, "dist", "src", "api", "server.js");
const WORKER_ENTRY = path.join(PROJECT_ROOT, "dist", "src", "workers", "index.js");

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 15000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function buildChildEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: "test",
    LOG_LEVEL: "error",
    DATABASE_URL:
      process.env.DATABASE_URL ??
      "postgresql://relayforge:relayforge@localhost:5433/relayforge?schema=public",
    REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6380",
    ENCRYPTION_KEY:
      process.env.ENCRYPTION_KEY ??
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ALLOW_PRIVATE_WEBHOOK_TARGETS: "true",
    OUTBOX_POLL_INTERVAL_MS: "50",
    RETRY_BASE_DELAY_MS: "60",
    RETRY_MULTIPLIER: "2",
    RETRY_MAX_DELAY_MS: "250",
    RETRY_JITTER_MAX_MS: "20",
    DEFAULT_MAX_ATTEMPTS: "4",
    DEFAULT_TIMEOUT_MS: "1500",
    WORKER_LOCK_DURATION_MS: "2000",
    WORKER_STALLED_INTERVAL_MS: "1000",
    LEASE_REAPER_INTERVAL_MS: "250",
    LEASE_GRACE_MS: "1000",
    ...overrides
  };
}

async function spawnApiProcess(port: number): Promise<ChildProcess> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [API_ENTRY], {
    cwd: PROJECT_ROOT,
    env: buildChildEnv({ PORT: String(port) }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d.toString("utf8")));

  await waitForCondition(async () => {
    if (child.exitCode !== null) {
      throw new Error(
        `API exited prematurely (code ${child.exitCode}): ${stderrChunks.join("")}`
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`);
      return res.status === 200;
    } catch {
      return false;
    }
  }, 15000);

  return child;
}

async function spawnWorkerProcess(
  envOverrides: Record<string, string> = {}
): Promise<ChildProcess> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [WORKER_ENTRY], {
    cwd: PROJECT_ROOT,
    env: buildChildEnv(envOverrides),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d.toString("utf8")));
  // Give worker a brief moment to connect to PG/Redis and start polling
  await new Promise((r) => setTimeout(r, 400));
  if (child.exitCode !== null) {
    throw new Error(
      `Worker exited prematurely (code ${child.exitCode}): ${stderrChunks.join("")}`
    );
  }
  return child;
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill();
  });
}

describe("Phase 6: Multi-Process E2E Resilience Suite", () => {
  let receiver: FlakyReceiverHandle;
  let apiChild: ChildProcess | null = null;
  let workerChild: ChildProcess | null = null;
  let apiBase = "";
  let apiKey = "";
  let queueRedis: ReturnType<typeof createRedisConnection>;

  beforeAll(async () => {
    configureTestEnv();
    queueRedis = createRedisConnection("e2e-cleanup");
    receiver = await startFlakyReceiver(0, { mode: "always_200" });
  });

  beforeEach(async () => {
    await resetDatabase();
    await queueRedis.flushdb();
    receiver.reset();
    receiver.setConfig({ mode: "always_200", verifySecret: undefined });

    const tenantRepo = new TenantRepository(getPrisma());
    const created = await tenantRepo.createTenantWithApiKey("E2E Tenant");
    apiKey = created.rawApiKey;
  });

  afterEach(async () => {
    await stopChildProcess(workerChild);
    await stopChildProcess(apiChild);
    workerChild = null;
    apiChild = null;
  });

  afterAll(async () => {
    await receiver.close();
    await Promise.allSettled([queueRedis.quit(), teardownConnections()]);
  });

  it("delivers signed webhook end-to-end and serves OpenAPI spec", async () => {
    const port = await getFreePort();
    apiBase = `http://127.0.0.1:${port}`;
    apiChild = await spawnApiProcess(port);
    workerChild = await spawnWorkerProcess();

    const specRes = await fetch(`${apiBase}/api/openapi.json`);
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as { openapi: string };
    expect(spec.openapi).toBe("3.1.0");

    const epRes = await fetch(`${apiBase}/api/v1/endpoints`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ url: receiver.url })
    });
    expect(epRes.status).toBe(201);
    const epData = (await epRes.json()) as { data: { secret: string } };
    receiver.setConfig({ mode: "always_200", verifySecret: epData.data.secret });

    const evtRes = await fetch(`${apiBase}/api/v1/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        eventType: "payment.succeeded",
        payload: { paymentId: "pay_e2e_1", amount: 1200 }
      })
    });
    expect(evtRes.status).toBe(202);
    const evtData = (await evtRes.json()) as {
      data: { deliveries: Array<{ id: string }> };
    };
    const deliveryId = evtData.data.deliveries[0]!.id;

    await waitForCondition(async () => {
      const row = await getPrisma().delivery.findUnique({ where: { id: deliveryId } });
      return row?.status === "DELIVERED";
    });

    const reqs = receiver.getRequests();
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.signatureValid).toBe(true);
  }, 30000);

  it("recovers from fail_first_n, slow timeout, connection reset, and dead-letter replay", async () => {
    const port = await getFreePort();
    apiBase = `http://127.0.0.1:${port}`;
    apiChild = await spawnApiProcess(port);
    workerChild = await spawnWorkerProcess();

    const epRes = await fetch(`${apiBase}/api/v1/endpoints`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        url: receiver.url,
        maxAttempts: 3,
        timeoutMs: 1000
      })
    });
    const epData = (await epRes.json()) as { data: { secret: string } };

    // 1. Temporary failure -> success
    receiver.setConfig({
      mode: "fail_first_n",
      failCount: 2,
      verifySecret: epData.data.secret
    });
    const evt1 = (await (
      await fetch(`${apiBase}/api/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ eventType: "e2e.flaky", payload: { n: 1 } })
      })
    ).json()) as { data: { deliveries: Array<{ id: string }> } };

    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({
        where: { id: evt1.data.deliveries[0]!.id }
      });
      return d?.status === "DELIVERED";
    });
    expect(receiver.getRequests()).toHaveLength(3);

    // 2. Slow timeout -> recovery
    receiver.reset();
    receiver.setConfig({ mode: "slow", delayMs: 2500 });
    const evt2 = (await (
      await fetch(`${apiBase}/api/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ eventType: "e2e.timeout", payload: { n: 2 } })
      })
    ).json()) as { data: { deliveries: Array<{ id: string }> } };
    const dlv2Id = evt2.data.deliveries[0]!.id;

    await waitForCondition(async () => {
      const cnt = await getPrisma().deliveryAttempt.count({
        where: { deliveryId: dlv2Id }
      });
      return cnt >= 1;
    });
    receiver.setConfig({ mode: "always_200" });

    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({ where: { id: dlv2Id } });
      return d?.status === "DELIVERED";
    });

    // 3. Connection reset -> recovery
    receiver.reset();
    receiver.setConfig({ mode: "reset_connection" });
    const evt3 = (await (
      await fetch(`${apiBase}/api/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ eventType: "e2e.reset", payload: { n: 3 } })
      })
    ).json()) as { data: { deliveries: Array<{ id: string }> } };
    const dlv3Id = evt3.data.deliveries[0]!.id;

    await waitForCondition(async () => {
      const cnt = await getPrisma().deliveryAttempt.count({
        where: { deliveryId: dlv3Id }
      });
      return cnt >= 1;
    });
    receiver.setConfig({ mode: "always_200" });

    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({ where: { id: dlv3Id } });
      return d?.status === "DELIVERED";
    });

    // 4. Permanent failure -> DEAD_LETTERED -> Replay
    receiver.reset();
    receiver.setConfig({ mode: "always_500" });
    const evt4 = (await (
      await fetch(`${apiBase}/api/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ eventType: "e2e.dlq", payload: { n: 4 } })
      })
    ).json()) as { data: { deliveries: Array<{ id: string }> } };
    const dlv4Id = evt4.data.deliveries[0]!.id;

    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({ where: { id: dlv4Id } });
      return d?.status === "DEAD_LETTERED";
    });

    receiver.setConfig({ mode: "always_200" });
    const replayRes = await fetch(`${apiBase}/api/v1/deliveries/${dlv4Id}/replay`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` }
    });
    expect(replayRes.status).toBe(202);

    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({ where: { id: dlv4Id } });
      return d?.status === "DELIVERED" && d.generation === 2;
    });
  }, 30000);

  it("survives API restart after event persistence and worker restart during processing", async () => {
    const port = await getFreePort();
    apiBase = `http://127.0.0.1:${port}`;
    apiChild = await spawnApiProcess(port);

    await fetch(`${apiBase}/api/v1/endpoints`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ url: receiver.url })
    });

    // Publish event with NO worker running, then terminate API process
    const evtRes = await fetch(`${apiBase}/api/v1/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ eventType: "e2e.api_restart", payload: { ok: true } })
    });
    expect(evtRes.status).toBe(202);
    const evtData = (await evtRes.json()) as {
      data: { deliveries: Array<{ id: string }> };
    };
    const dlv1Id = evtData.data.deliveries[0]!.id;

    await stopChildProcess(apiChild);
    apiChild = null;

    // Outbox still holds unpublished event; starting worker delivers it
    workerChild = await spawnWorkerProcess();
    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({ where: { id: dlv1Id } });
      return d?.status === "DELIVERED";
    });

    // Restart API and test worker restart mid-retry
    apiChild = await spawnApiProcess(port);
    receiver.setConfig({ mode: "fail_first_n", failCount: 1 });
    const evt2Res = await fetch(`${apiBase}/api/v1/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        eventType: "e2e.worker_restart",
        payload: { ok: true }
      })
    });
    const evt2Data = (await evt2Res.json()) as {
      data: { deliveries: Array<{ id: string }> };
    };
    const dlv2Id = evt2Data.data.deliveries[0]!.id;

    // Restart worker process right after first attempt is recorded
    await waitForCondition(async () => {
      const cnt = await getPrisma().deliveryAttempt.count({
        where: { deliveryId: dlv2Id }
      });
      return cnt >= 1;
    });
    await stopChildProcess(workerChild);
    workerChild = await spawnWorkerProcess();

    await waitForCondition(async () => {
      const d = await getPrisma().delivery.findUnique({ where: { id: dlv2Id } });
      return d?.status === "DELIVERED";
    });
  }, 30000);

  it("buffers outbox safely during Redis interruption and recovers automatically when Redis returns", async () => {
    // Local TCP proxy in front of Redis (port 6380) so we can sever & restore Redis connectivity
    const activeSockets = new Set<net.Socket>();
    const proxyPort = await getFreePort();

    const startProxy = () => {
      const proxy = net.createServer((clientSocket) => {
        const upstream = net.connect(6380, "127.0.0.1");
        activeSockets.add(clientSocket);
        activeSockets.add(upstream);

        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);

        const cleanup = () => {
          activeSockets.delete(clientSocket);
          activeSockets.delete(upstream);
          clientSocket.destroy();
          upstream.destroy();
        };
        clientSocket.on("error", cleanup);
        upstream.on("error", cleanup);
        clientSocket.on("close", cleanup);
        upstream.on("close", cleanup);
      });
      return new Promise<net.Server>((resolve) => {
        proxy.listen(proxyPort, "127.0.0.1", () => resolve(proxy));
      });
    };

    let proxyServer = await startProxy();
    const apiPort = await getFreePort();
    apiBase = `http://127.0.0.1:${apiPort}`;

    try {
      apiChild = await spawnApiProcess(apiPort);
      workerChild = await spawnWorkerProcess({
        REDIS_URL: `redis://127.0.0.1:${proxyPort}`
      });

      await fetch(`${apiBase}/api/v1/endpoints`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ url: receiver.url })
      });

      // Sever Redis connection through proxy
      for (const s of activeSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));

      // Publish event while Redis is unreachable to the worker/outbox dispatcher
      const evtRes = await fetch(`${apiBase}/api/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          eventType: "e2e.redis_outage",
          payload: { buffered: true }
        })
      });
      expect(evtRes.status).toBe(202);
      const evtData = (await evtRes.json()) as {
        data: { deliveries: Array<{ id: string }> };
      };
      const deliveryId = evtData.data.deliveries[0]!.id;

      await new Promise((r) => setTimeout(r, 400));
      const outboxDuringOutage = await getPrisma().outboxEvent.findFirstOrThrow({
        where: { deliveryId }
      });
      expect(outboxDuringOutage.publishedAt).toBeNull();
      expect(workerChild.exitCode).toBeNull();

      // Restore Redis proxy -> OutboxDispatcher recovers & worker delivers
      proxyServer = await startProxy();

      await waitForCondition(async () => {
        const d = await getPrisma().delivery.findUnique({
          where: { id: deliveryId }
        });
        return d?.status === "DELIVERED";
      });

      const outboxAfterRecovery = await getPrisma().outboxEvent.findFirstOrThrow({
        where: { deliveryId }
      });
      expect(outboxAfterRecovery.publishedAt).not.toBeNull();
    } finally {
      for (const s of activeSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => {
        if (!proxyServer.listening) {
          resolve();
          return;
        }
        proxyServer.close(() => resolve());
      });
    }
  }, 30000);
});
