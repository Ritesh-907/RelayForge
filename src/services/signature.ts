import crypto from "node:crypto";

const AES_ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const KEY_BYTES = 32;

function parseEncryptionKey(hexKey: string): Buffer {
  const key = Buffer.from(hexKey, "hex");
  if (key.length !== KEY_BYTES) {
    throw new Error("Encryption key must be 32 bytes (64 hex chars)");
  }
  return key;
}

/**
 * Generates a high-entropy webhook signing secret (`whsec_...`).
 */
export function generateEndpointSecret(): string {
  return `whsec_${crypto.randomBytes(32).toString("base64url")}`;
}

/**
 * Encrypts secret material using AES-256-GCM (`iv:tag:ciphertext` in base64url).
 */
export function encryptSecret(plaintext: string, encryptionKeyHex: string): string {
  const key = parseEncryptionKey(encryptionKeyHex);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final()
  ]);
  const authTag = cipher.getAuthTag();

  return [
    iv.toString("base64url"),
    authTag.toString("base64url"),
    encrypted.toString("base64url")
  ].join(":");
}

/**
 * Decrypts AES-256-GCM encrypted secret material.
 */
export function decryptSecret(payload: string, encryptionKeyHex: string): string {
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted secret payload");
  }
  const [ivB64, tagB64, ciphertextB64] = parts as [string, string, string];
  const key = parseEncryptionKey(encryptionKeyHex);
  const iv = Buffer.from(ivB64, "base64url");
  const authTag = Buffer.from(tagB64, "base64url");
  const ciphertext = Buffer.from(ciphertextB64, "base64url");

  const decipher = crypto.createDecipheriv(AES_ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final()
  ]);
  return decrypted.toString("utf8");
}

export interface GeneratedApiKey {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
}

/**
 * Generates a tenant API key (`rf_live_<prefix>_<secret>`) and its SHA-256 hash.
 */
export function generateApiKey(): GeneratedApiKey {
  const prefixPart = crypto.randomBytes(4).toString("hex"); // 8 chars
  const secretPart = crypto.randomBytes(24).toString("base64url");
  const keyPrefix = `rf_live_${prefixPart}`;
  const rawKey = `${keyPrefix}_${secretPart}`;
  return {
    rawKey,
    keyPrefix,
    keyHash: hashApiKey(rawKey)
  };
}

/**
 * Computes a deterministic SHA-256 hex digest of an API key for storage lookup.
 */
export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

/**
 * Computes HMAC-SHA256 webhook signature header (`v1=<hex>[,v1=<hex>]`)
 * over the canonical `<timestamp>.<rawBody>` message.
 */
export function signWebhookPayload(params: {
  rawBody: string;
  timestampSeconds: number;
  secrets: string[];
}): string {
  if (params.secrets.length === 0) {
    throw new Error("At least one signing secret is required");
  }
  const signedPayload = `${params.timestampSeconds}.${params.rawBody}`;
  return params.secrets
    .map((secret) => {
      const hex = crypto
        .createHmac("sha256", secret)
        .update(signedPayload, "utf8")
        .digest("hex");
      return `v1=${hex}`;
    })
    .join(",");
}

/**
 * Verifies an incoming `X-RelayForge-Signature` header using constant-time
 * comparison and replay-window tolerance checks.
 */
export function verifyRelayForgeSignature(params: {
  rawBody: Buffer | string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const {
    rawBody,
    timestampHeader,
    signatureHeader,
    secret,
    toleranceSeconds = 300,
    nowSeconds = Math.floor(Date.now() / 1000)
  } = params;

  if (!timestampHeader || !signatureHeader) return false;

  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts) || ts < 0) return false;

  if (Math.abs(nowSeconds - ts) > toleranceSeconds) return false;

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const signedPayload = `${ts}.${bodyStr}`;
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(signedPayload, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "utf8");

  const signatures = signatureHeader
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3));

  return signatures.some((sigHex) => {
    const actualBuf = Buffer.from(sigHex, "utf8");
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
  });
}
