import { startFlakyReceiver, type FlakyMode } from "./server.js";

async function main(): Promise<void> {
  const port = Number(process.env.FLAKY_RECEIVER_PORT ?? 4001);
  const mode = (process.env.FLAKY_RECEIVER_MODE ?? "fail_first_n") as FlakyMode;
  const failCount = Number(process.env.FLAKY_RECEIVER_FAIL_COUNT ?? 2);
  const verifySecret = process.env.FLAKY_RECEIVER_SECRET;

  const receiver = await startFlakyReceiver(port, {
    mode,
    failCount,
    verifySecret
  });

  console.log(`RelayForge Flaky Receiver listening on ${receiver.url}`);
  console.log(`  Mode       : ${mode}`);
  console.log(`  Control API: http://127.0.0.1:${receiver.port}/__control`);
  console.log(`  Stats API  : http://127.0.0.1:${receiver.port}/__stats`);

  const shutdown = async () => {
    await receiver.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main();
