import http from "node:http";
import { verifyRelayForgeSignature } from "../../src/services/signature.js";

export type FlakyMode =
  | "always_200"
  | "always_500"
  | "random_500"
  | "fail_first_n"
  | "rate_limit_429"
  | "slow"
  | "reset_connection";

export interface FlakyReceiverConfig {
  mode: FlakyMode;
  failCount?: number;
  failStatusCode?: number;
  failRate?: number;
  retryAfterSeconds?: number;
  delayMs?: number;
  verifySecret?: string;
  toleranceSeconds?: number;
}

export interface RecordedDeliveryRequest {
  requestIndex: number;
  receivedAt: string;
  method: string;
  path: string;
  eventId: string | null;
  deliveryId: string | null;
  attempt: string | null;
  timestamp: string | null;
  signature: string | null;
  signatureValid: boolean | null;
  rawBody: string;
  respondedStatus: number | "RESET";
}

export interface FlakyReceiverHandle {
  server: http.Server;
  url: string;
  port: number;
  setConfig: (next: Partial<FlakyReceiverConfig>) => void;
  reset: () => void;
  getRequests: () => RecordedDeliveryRequest[];
  close: () => Promise<void>;
}

export function createFlakyReceiverServer(
  initialConfig: FlakyReceiverConfig = { mode: "always_200" }
): FlakyReceiverHandle {
  let config: FlakyReceiverConfig = { ...initialConfig };
  let requestCounter = 0;
  let modeCounter = 0;
  const requests: RecordedDeliveryRequest[] = [];

  const setConfig = (next: Partial<FlakyReceiverConfig>): void => {
    config = { ...config, ...next };
    modeCounter = 0;
  };

  const reset = (): void => {
    requestCounter = 0;
    modeCounter = 0;
    requests.length = 0;
  };

  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? "/";

    if (req.method === "GET" && reqPath === "/__stats") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          config: { ...config, verifySecret: config.verifySecret ? "[SET]" : undefined },
          totalRequests: requestCounter,
          modeRequests: modeCounter,
          requests
        })
      );
      return;
    }

    if (req.method === "POST" && reqPath === "/__reset") {
      reset();
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ reset: true }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.method === "POST" && reqPath === "/__control") {
        try {
          const body = JSON.parse(rawBody) as Partial<FlakyReceiverConfig>;
          setConfig(body);
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ updated: true, mode: config.mode }));
        } catch {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "Invalid JSON control payload" }));
        }
        return;
      }

      requestCounter += 1;
      modeCounter += 1;

      const eventId = headerAsString(req.headers["x-relayforge-event-id"]);
      const deliveryId = headerAsString(req.headers["x-relayforge-delivery-id"]);
      const attempt = headerAsString(req.headers["x-relayforge-attempt"]);
      const timestamp = headerAsString(req.headers["x-relayforge-timestamp"]);
      const signature = headerAsString(req.headers["x-relayforge-signature"]);

      const signatureValid = config.verifySecret
        ? verifyRelayForgeSignature({
            rawBody,
            timestampHeader: timestamp ?? undefined,
            signatureHeader: signature ?? undefined,
            secret: config.verifySecret,
            toleranceSeconds: config.toleranceSeconds
          })
        : null;

      const recordBase: Omit<RecordedDeliveryRequest, "respondedStatus"> = {
        requestIndex: requestCounter,
        receivedAt: new Date().toISOString(),
        method: req.method ?? "POST",
        path: reqPath,
        eventId,
        deliveryId,
        attempt,
        timestamp,
        signature,
        signatureValid,
        rawBody
      };

      const finishWithStatus = (
        status: number,
        body: Record<string, unknown>,
        extraHeaders: Record<string, string> = {}
      ) => {
        requests.push({ ...recordBase, respondedStatus: status });
        if (res.destroyed || req.socket.destroyed) return;
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        for (const [k, v] of Object.entries(extraHeaders)) {
          res.setHeader(k, v);
        }
        res.end(JSON.stringify(body));
      };

      switch (config.mode) {
        case "always_200":
          finishWithStatus(200, { ok: true, mode: "always_200" });
          return;

        case "always_500":
          finishWithStatus(500, { error: "Simulated persistent failure" });
          return;

        case "random_500": {
          const rate = config.failRate ?? 0.5;
          if (Math.random() < rate) {
            finishWithStatus(500, { error: "Simulated random 500" });
          } else {
            finishWithStatus(200, { ok: true, mode: "random_500" });
          }
          return;
        }

        case "fail_first_n": {
          const n = config.failCount ?? 2;
          const failStatus = config.failStatusCode ?? 500;
          if (modeCounter <= n) {
            finishWithStatus(failStatus, {
              error: `Simulated failure ${modeCounter} of ${n}`
            });
          } else {
            finishWithStatus(200, {
              ok: true,
              recoveredAfter: n,
              modeCounter
            });
          }
          return;
        }

        case "rate_limit_429": {
          const retryAfter = String(config.retryAfterSeconds ?? 1);
          const limitCount = config.failCount;
          if (limitCount === undefined || modeCounter <= limitCount) {
            finishWithStatus(
              429,
              { error: "Rate limited by receiver" },
              { "Retry-After": retryAfter }
            );
          } else {
            finishWithStatus(200, { ok: true, recoveredFrom429: true });
          }
          return;
        }

        case "slow": {
          const delayMs = config.delayMs ?? 2000;
          const timer = setTimeout(() => {
            finishWithStatus(200, { ok: true, delayedMs: delayMs });
          }, delayMs);
          timer.unref();
          return;
        }

        case "reset_connection": {
          requests.push({ ...recordBase, respondedStatus: "RESET" });
          req.socket.destroy();
          return;
        }
      }
    });
  });

  const getBoundPort = (): number => {
    const addr = server.address();
    return addr && typeof addr === "object" ? addr.port : 0;
  };

  return {
    server,
    get url() {
      return `http://127.0.0.1:${getBoundPort()}/webhook`;
    },
    get port() {
      return getBoundPort();
    },
    setConfig,
    reset,
    getRequests: () => [...requests],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };

  // Helper bound via closure after listen
  function headerAsString(value: string | string[] | undefined): string | null {
    if (Array.isArray(value)) return value[0] ?? null;
    return value ?? null;
  }
}

export async function startFlakyReceiver(
  port = 0,
  initialConfig?: FlakyReceiverConfig
): Promise<FlakyReceiverHandle> {
  const handle = createFlakyReceiverServer(initialConfig);
  await new Promise<void>((resolve) => {
    handle.server.listen(port, "127.0.0.1", () => resolve());
  });
  return handle;
}
