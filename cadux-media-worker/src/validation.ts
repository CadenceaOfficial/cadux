import { decodeBase64Strict, validateEcdhP256Spki } from "./auth";
import { isUnsafeObjectKey } from "./firestore";
import type {
  EncryptedMediaMetadata,
  MediaCategory,
  MediaEncryptionEnvelope,
  MediaLimits,
  PlainMediaMetadata,
  WrappedMediaKeyEntry,
} from "./types";

export const SAFE_UID_PATTERN = /^[A-Za-z0-9_-]{3,128}$/;
export const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const SAFE_HANDLE_PATTERN = /^(tgt_[a-f0-9]{24}|rec:[A-Za-z0-9_-]{3,128})$/;
export const HEX_SHA_PATTERN = /^[a-f0-9]{16,64}$/i;

export const MAX_JSON_BODY_BYTES = 131_072; // 128 KiB
export const MAX_ENCRYPTED_METADATA_BYTES = 16_384;
export const MAX_WRAPPED_FEK_MIN_BYTES = 32;
export const MAX_WRAPPED_FEK_MAX_BYTES = 96;
export const MAX_WRAPPED_KEY_COUNT = 200;
export const MAX_UPLOAD_OVERHEAD_BYTES = 65_536; // Chunk framing + AES-GCM tags headroom

export const RECOVERY_TARGET_SUFFIX = "__recovery__";
export const AWAITING_KEY_SUFFIX = "__awaiting_key__";

export const ALLOWED_CATEGORIES = new Set<MediaCategory>(["image", "video", "audio", "document"]);
export const BLOCKED_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-msdownload",
  "application/vnd.android.package-archive",
  "application/x-sh",
]);

export function makeTargetKey(uid: string, deviceIdOrMarker: string): string {
  return `${uid}:${deviceIdOrMarker}`;
}

export function makeRecoveryHandle(uid: string): string {
  return `rec:${uid}`;
}

export function isReservedDeviceId(deviceId: string): boolean {
  return (
    deviceId === RECOVERY_TARGET_SUFFIX
    || deviceId === AWAITING_KEY_SUFFIX
    || /^__.*__$/.test(deviceId)
    || deviceId.startsWith("tgt_")
    || deviceId.startsWith("rec:")
    || deviceId.includes(":")
  );
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createMediaId(nowMs: number): string {
  return `med_${nowMs.toString(36)}_${randomHex(16)}`;
}

export function createTargetHandle(): string {
  return `tgt_${randomHex(12)}`;
}

export function createChallengeId(): string {
  return `chl_${randomHex(16)}`;
}

export function createPurgeJobToken(): string {
  return `prg_${randomHex(16)}`;
}

export function expectedPartSizeBytes(
  encryptedSizeBytes: number,
  chunkBytes: number,
  partNumber: number,
  partCount: number,
): number {
  if (partNumber < partCount) return chunkBytes;
  return encryptedSizeBytes - (partCount - 1) * chunkBytes;
}

export function resolveMediaLimits(env: {
  MEDIA_MAX_FILE_BYTES?: string;
  MEDIA_CHUNK_BYTES?: string;
  MEDIA_RETENTION_SECONDS?: string;
  MEDIA_UPLOAD_ABANDON_SECONDS?: string;
  MEDIA_DEVICE_STALE_SECONDS?: string;
  MEDIA_PRESIGN_UPLOAD_TTL_SECONDS?: string;
  MEDIA_PRESIGN_DOWNLOAD_TTL_SECONDS?: string;
  MEDIA_CRON_MAX_ITEMS_PER_PHASE?: string;
  MEDIA_CRON_SUBREQUEST_BUDGET?: string;
}): MediaLimits {
  const positiveInt = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  const rawSubBudget = Number(env.MEDIA_CRON_SUBREQUEST_BUDGET);
  const cronSubrequestBudget = Number.isFinite(rawSubBudget) && rawSubBudget > 0
    ? Math.max(20, Math.min(900, Math.floor(rawSubBudget)))
    : null;
  return {
    maxFileBytes: positiveInt(env.MEDIA_MAX_FILE_BYTES, 50 * 1024 * 1024),
    chunkBytes: Math.max(5 * 1024 * 1024, positiveInt(env.MEDIA_CHUNK_BYTES, 5 * 1024 * 1024)),
    retentionSeconds: positiveInt(env.MEDIA_RETENTION_SECONDS, 7 * 86_400),
    uploadAbandonSeconds: positiveInt(env.MEDIA_UPLOAD_ABANDON_SECONDS, 86_400),
    deviceStaleSeconds: positiveInt(env.MEDIA_DEVICE_STALE_SECONDS, 30 * 86_400),
    presignUploadTtlSeconds: positiveInt(env.MEDIA_PRESIGN_UPLOAD_TTL_SECONDS, 900),
    presignDownloadTtlSeconds: positiveInt(env.MEDIA_PRESIGN_DOWNLOAD_TTL_SECONDS, 300),
    cronMaxItemsPerPhase: Math.min(50, positiveInt(env.MEDIA_CRON_MAX_ITEMS_PER_PHASE, 50)),
    cronSubrequestBudget,
  };
}

export function parseAllowedOrigins(raw: string | undefined): Set<string> {
  const defaults = [
    "https://cadenceaofficial.github.io",
    "https://cadux-22a5d.web.app",
    "https://cadux-22a5d.firebaseapp.com",
    "https://localhost",
    "capacitor://localhost",
  ];
  return new Set(raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : defaults);
}

export function isOriginAllowed(
  origin: string,
  allowedOrigins: Set<string>,
  allowLocalhostOrigins: boolean,
): boolean {
  if (allowedOrigins.has(origin)) return true;
  if (!allowLocalhostOrigins) return false;
  try {
    const url = new URL(origin);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      return url.protocol === "http:" || url.protocol === "https:";
    }
  } catch {
    return false;
  }
  return false;
}

export function isAllowedMimeType(mime: string): boolean {
  const clean = mime.split(";")[0].trim().toLowerCase();
  if (!clean || clean.length > 120 || !clean.includes("/")) return false;
  if (BLOCKED_MIME_TYPES.has(clean)) return false;
  return /^(image|video|audio|application|text)\/[a-z0-9.+-]+$/i.test(clean);
}

export function validateOptionalNumericMeta(
  raw: unknown,
  min: number,
  max: number,
): { valid: boolean; value: number | null } {
  if (raw === undefined || raw === null) return { valid: true, value: null };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    return { valid: false, value: null };
  }
  return { valid: true, value: raw };
}

export function isTransportModeEnvelope(rawEncryption: unknown, encryptionMode: unknown): boolean {
  if (encryptionMode === "transport-tls-sse-b2") return true;
  if (rawEncryption && typeof rawEncryption === "object" && !Array.isArray(rawEncryption)) {
    return (rawEncryption as Record<string, unknown>).version === "cadux-media-transport-v1";
  }
  return false;
}

export function sanitizeFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\\/]+/g, "_")
    .trim();
  return cleaned.slice(0, 240);
}

export function validatePlainMediaMetadata(
  raw: unknown,
  expectedMimeType: string,
  metaNums: { durationMs: number | null; width: number | null; height: number | null },
): PlainMediaMetadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid_media_metadata");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.fileName !== "string") {
    throw new Error("invalid_media_metadata");
  }
  const fileName = sanitizeFileName(obj.fileName);
  if (!fileName) {
    throw new Error("invalid_media_metadata");
  }
  const cleanMime = typeof obj.mimeType === "string" ? obj.mimeType.split(";")[0].trim().toLowerCase() : expectedMimeType.split(";")[0].trim().toLowerCase();
  if (!isAllowedMimeType(cleanMime) || cleanMime !== expectedMimeType.split(";")[0].trim().toLowerCase()) {
    throw new Error("invalid_media_metadata");
  }
  let caption: string | undefined;
  if (obj.caption !== undefined && obj.caption !== null) {
    if (typeof obj.caption !== "string") throw new Error("invalid_media_metadata");
    const trimmedCaption = obj.caption.trim();
    if (trimmedCaption.length > 1000) throw new Error("invalid_media_metadata");
    if (trimmedCaption) caption = trimmedCaption;
  }
  return {
    fileName,
    mimeType: cleanMime,
    ...(caption ? { caption } : {}),
    ...(metaNums.durationMs !== null ? { durationMs: metaNums.durationMs } : {}),
    ...(metaNums.width !== null ? { width: metaNums.width } : {}),
    ...(metaNums.height !== null ? { height: metaNums.height } : {}),
  };
}

export function validateEncryptedMetadata(raw: unknown): EncryptedMediaMetadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid_encrypted_metadata");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.ivB64 !== "string" || typeof obj.ciphertextB64 !== "string") {
    throw new Error("invalid_encrypted_metadata");
  }
  const iv = decodeBase64Strict(obj.ivB64, 24);
  if (iv.byteLength !== 12) throw new Error("invalid_encrypted_metadata");
  decodeBase64Strict(obj.ciphertextB64, MAX_ENCRYPTED_METADATA_BYTES);
  return {
    ivB64: obj.ivB64.trim(),
    ciphertextB64: obj.ciphertextB64.trim(),
  };
}

export async function validateWrappedKeyEntry(
  raw: unknown,
  expectedKeyVersion: number,
): Promise<WrappedMediaKeyEntry | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.keyVersion !== "number"
    || !Number.isInteger(rec.keyVersion)
    || rec.keyVersion < 1
    || rec.keyVersion !== expectedKeyVersion
    || typeof rec.ephemeralPubB64 !== "string"
    || typeof rec.wrappedFekB64 !== "string"
  ) {
    return null;
  }
  try {
    await validateEcdhP256Spki(rec.ephemeralPubB64);
    const wrapped = decodeBase64Strict(rec.wrappedFekB64, MAX_WRAPPED_FEK_MAX_BYTES);
    if (wrapped.byteLength < MAX_WRAPPED_FEK_MIN_BYTES || wrapped.byteLength > MAX_WRAPPED_FEK_MAX_BYTES) {
      return null;
    }
  } catch {
    return null;
  }
  return {
    keyVersion: rec.keyVersion,
    ephemeralPubB64: rec.ephemeralPubB64.trim(),
    wrappedFekB64: rec.wrappedFekB64.trim(),
  };
}

export async function validateEncryptionEnvelope(
  raw: unknown,
  expectedTargets: Map<string, { keyVersion: number }>,
): Promise<MediaEncryptionEnvelope | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.version !== "cadux-media-e2ee-v1"
    || obj.payloadCipher !== "AES-256-GCM-CHUNKED-V1"
    || obj.keyWrapAlg !== "ECDH-P256-HKDF-SHA256-AES256GCM"
    || typeof obj.baseNonceB64 !== "string"
  ) {
    return null;
  }
  try {
    const nonce = decodeBase64Strict(obj.baseNonceB64, 32);
    if (nonce.byteLength !== 12) return null;
  } catch {
    return null;
  }

  if (!obj.wrappedKeys || typeof obj.wrappedKeys !== "object" || Array.isArray(obj.wrappedKeys)) {
    return null;
  }

  const wrappedRaw = obj.wrappedKeys as Record<string, unknown>;
  const entries = Object.entries(wrappedRaw);
  if (entries.length > MAX_WRAPPED_KEY_COUNT || entries.length !== expectedTargets.size) {
    return null;
  }

  const cleanedWrapped = new Map<string, WrappedMediaKeyEntry>();
  for (const [key, entry] of entries) {
    if (isUnsafeObjectKey(key) || !expectedTargets.has(key) || cleanedWrapped.has(key)) {
      return null;
    }
    const targetInfo = expectedTargets.get(key)!;
    const validEntry = await validateWrappedKeyEntry(entry, targetInfo.keyVersion);
    if (!validEntry) return null;
    cleanedWrapped.set(key, validEntry);
  }

  for (const requiredKey of expectedTargets.keys()) {
    if (!cleanedWrapped.has(requiredKey)) return null;
  }

  return {
    version: "cadux-media-e2ee-v1",
    payloadCipher: "AES-256-GCM-CHUNKED-V1",
    keyWrapAlg: "ECDH-P256-HKDF-SHA256-AES256GCM",
    baseNonceB64: obj.baseNonceB64.trim(),
    wrappedKeys: cleanedWrapped,
  };
}
