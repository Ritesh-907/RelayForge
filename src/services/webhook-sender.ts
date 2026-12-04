import { request, type Agent, type Dispatcher } from "undici";
import { AppError } from "../shared/errors.js";
import {
  createSsrfSafeAgent,
  SsrfBlockedError,
  validateDestinationUrl
} from "./destination-validator.js";
import { signWebhookPayload } from "./signature.js";

const MAX_READ_BYTES = 64 * 1024;
const MAX_SNIPPET_BYTES = 1024;

export interface SendWebhookParams {
  url: string;
  eventId: string;
  deliveryId: string;
  attemptNumber: number;
  rawBody: string;
  secrets: string[];
  timeoutMs: number;
  allowPrivateTargets?: boolean;
  dispatcher?: Dispatcher;
}

export interface SendWebhookResult {
  ok: boolean;
  httpStatus: number | null;
  retryAfterHeader: string | null;
  responseBodySnippet: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
}

/**
 * Truncates and sanitizes response body text to at most `maxBytes` UTF-8 bytes
 * without emitting control characters.
 */
export function sanitizeResponseSnippet(
  rawText: string,
  maxBytes = MAX_SNIPPET_BYTES
): string | null {
  if (!rawText) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = rawText.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  if (!cleaned) return null;

  const buf = Buffer.from(cleaned, "utf8");
  if (buf.length <= maxBytes) {
    return cleaned;
  }

  let sliced = buf.subarray(0, maxBytes).toString("utf8");
  while (
    Buffer.byteLength(sliced, "utf8") > maxBytes ||
    sliced.endsWith("\uFFFD")
  ) {
    sliced = sliced.slice(0, -1);
  }
  return sliced;
}

function isSsrfError(err: unknown): err is Error {
  if (err instanceof SsrfBlockedError) return true;
  if (err instanceof AppError && err.code === "SSRF_TARGET_REJECTED") return true;
  if (
    typeof err === "object" &&
    err !== null &&
    "cause" in err &&
    (err as { cause?: unknown }).cause instanceof SsrfBlockedError
  ) {
    return true;
  }
  return false;
}

function extractErrorDetails(err: unknown): { code: string; message: string } {
  if (isSsrfError(err)) {
    return {
      code: "SSRF_BLOCKED",
      message: err.message.slice(0, 512)
    };
  }
  if (err instanceof Error) {
    const withCode = err as Error & { code?: string; cause?: { code?: string } };
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return {
        code: "ETIMEDOUT",
        message: "Outbound webhook request timed out"
      };
    }
    const code = withCode.code ?? withCode.cause?.code ?? "NETWORK_ERROR";
    return {
      code: String(code).slice(0, 64),
      message: err.message.slice(0, 512)
    };
  }
  return {
    code: "UNKNOWN_ERROR",
    message: String(err).slice(0, 512)
  };
}

async function readCappedBody(
  body: AsyncIterable<Uint8Array>
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = MAX_READ_BYTES - totalBytes;
    if (remaining <= 0) {
      break;
    }
    if (buf.length > remaining) {
      chunks.push(buf.subarray(0, remaining));
      totalBytes += remaining;
      break;
    }
    chunks.push(buf);
    totalBytes += buf.length;
  }

  return Buffer.concat(chunks).toString("utf8");
}

export class WebhookSender {
  private readonly defaultAgent: Agent;
  private readonly allowPrivateAgent: Agent;

  constructor() {
    this.defaultAgent = createSsrfSafeAgent({ allowPrivateTargets: false });
    this.allowPrivateAgent = createSsrfSafeAgent({ allowPrivateTargets: true });
  }

  async send(params: SendWebhookParams): Promise<SendWebhookResult> {
    const startedAt = new Date();
    const allowPrivateTargets = params.allowPrivateTargets ?? false;

    try {
      await validateDestinationUrl(params.url, { allowPrivateTargets });

      const timestampSeconds = Math.floor(startedAt.getTime() / 1000);
      const signature = signWebhookPayload({
        rawBody: params.rawBody,
        timestampSeconds,
        secrets: params.secrets
      });

      const dispatcher =
        params.dispatcher ??
        (allowPrivateTargets ? this.allowPrivateAgent : this.defaultAgent);

      const response = await request(params.url, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "user-agent": "RelayForge-Webhook/1.0",
          "x-relayforge-event-id": params.eventId,
          "x-relayforge-delivery-id": params.deliveryId,
          "x-relayforge-attempt": String(params.attemptNumber),
          "x-relayforge-timestamp": String(timestampSeconds),
          "x-relayforge-signature": signature
        },
        body: params.rawBody,
        // undici.request() does not follow HTTP redirects by default
        headersTimeout: params.timeoutMs,
        bodyTimeout: params.timeoutMs,
        signal: AbortSignal.timeout(params.timeoutMs),
        dispatcher
      });

      const rawResponseText = await readCappedBody(response.body);
      const snippet = sanitizeResponseSnippet(rawResponseText);
      const finishedAt = new Date();
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
      const httpStatus = response.statusCode;
      const rawRetryAfter = response.headers["retry-after"];
      const retryAfterHeader = Array.isArray(rawRetryAfter)
        ? (rawRetryAfter[0] ?? null)
        : (rawRetryAfter ?? null);

      if (httpStatus >= 200 && httpStatus < 300) {
        return {
          ok: true,
          httpStatus,
          retryAfterHeader: null,
          responseBodySnippet: snippet,
          errorCode: null,
          errorMessage: null,
          startedAt,
          finishedAt,
          durationMs
        };
      }

      if (httpStatus >= 300 && httpStatus < 400) {
        return {
          ok: false,
          httpStatus,
          retryAfterHeader: null,
          responseBodySnippet: snippet,
          errorCode: "HTTP_REDIRECT_BLOCKED",
          errorMessage: `Endpoint returned HTTP ${httpStatus}; redirects are disabled`,
          startedAt,
          finishedAt,
          durationMs
        };
      }

      const errorCode =
        httpStatus === 408
          ? "HTTP_408"
          : httpStatus === 429
            ? "HTTP_429"
            : httpStatus >= 500
              ? "HTTP_5XX"
              : "HTTP_4XX";

      return {
        ok: false,
        httpStatus,
        retryAfterHeader: httpStatus === 429 ? retryAfterHeader : null,
        responseBodySnippet: snippet,
        errorCode,
        errorMessage: `Endpoint returned HTTP ${httpStatus}`,
        startedAt,
        finishedAt,
        durationMs
      };
    } catch (err) {
      const finishedAt = new Date();
      const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
      const details = extractErrorDetails(err);

      return {
        ok: false,
        httpStatus: null,
        retryAfterHeader: null,
        responseBodySnippet: null,
        errorCode: details.code,
        errorMessage: details.message,
        startedAt,
        finishedAt,
        durationMs
      };
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([
      this.defaultAgent.close(),
      this.allowPrivateAgent.close()
    ]);
  }
}
