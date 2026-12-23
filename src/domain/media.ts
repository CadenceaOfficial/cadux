import type { Timestamp } from "firebase/firestore";

export type MediaCategory = "image" | "video" | "audio" | "document";

export type MediaMessageStatus =
  | "uploading"
  | "available"
  | "purging"
  | "deleted_by_sender"
  | "purged"
  | "expired"
  | "aborted";

export type MediaDeliveryStatus =
  | "pending"
  | "pending_key"
  | "standby"
  | "claimed"
  | "acked"
  | "key_granted"
  | "stale_pruned"
  | "expired"
  | "deleted_by_sender"
  | "purged"
  | "aborted";

export interface PlainMediaMetadata {
  fileName: string;
  mimeType: string;
  caption?: string;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
}

export interface MediaEncryptionHeader {
  version: "cadux-media-transport-v1" | "cadux-media-e2ee-v1";
  payloadCipher: "NONE-HTTPS-SSE-B2" | "AES-256-GCM-CHUNKED-V1";
  keyWrapAlg: "NONE" | "ECDH-P256-HKDF-SHA256-AES256GCM";
  baseNonceB64: string;
}

export interface MediaMessage {
  id: string;
  mediaId: string;
  conversationId: string;
  senderId: string;
  mediaCategory: MediaCategory;
  mimeType?: string | null;
  mediaMetadata?: PlainMediaMetadata | null;
  plaintextSizeBytes: number;
  encryptedSizeBytes: number;
  chunkSizeBytes: number;
  partCount: number;
  ciphertextSha256: string;
  plaintextSha256: string;
  encryptionHeader?: MediaEncryptionHeader | null;
  targetUids: string[];
  pendingDeviceCount: number;
  status: MediaMessageStatus;
  createdAt: Timestamp | null;
  expiresAt: Timestamp | null;
  purgedAt: Timestamp | null;
}

export interface MediaDeliveryRecord {
  id: string;
  targetKey: string;
  uid: string;
  deviceId: string;
  platform: "web" | "android" | "recovery" | "pending_device";
  isSenderSyncCopy: boolean;
  status: MediaDeliveryStatus;
  createdAt: Timestamp | null;
  ackedAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface MediaUploadJob {
  localId: string;
  uid: string;
  conversationId: string;
  mediaId?: string;
  fileName: string;
  mimeType: string;
  mediaCategory: MediaCategory;
  caption?: string;
  sizeBytes: number;
  sha256?: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  partCount: number;
  completedParts: number;
  progress: number;
  status: "queued" | "hashing" | "uploading" | "completing" | "failed" | "cancelled";
  errorMessage?: string;
  createdAtMs: number;
  previewObjectUrl?: string;
}

export interface MediaDownloadJob {
  key: string;
  conversationId: string;
  mediaId: string;
  progress: number;
  status: "queued" | "downloading" | "verifying" | "saving" | "failed";
  errorMessage?: string;
}

export const MEDIA_LIMITS = {
  maxFileBytes: 50 * 1024 * 1024, // 50 MiB
  chunkBytes: 5 * 1024 * 1024, // 5 MiB
  retentionDays: 7,
} as const;

export const BLOCKED_MEDIA_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/x-msdownload",
  "application/vnd.android.package-archive",
  "application/x-sh",
]);

export function inferMediaCategoryFromMime(rawMime: string, fileName = ""): MediaCategory {
  const mime = rawMime.split(";")[0].trim().toLowerCase();
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (["jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "avif"].includes(ext)) return "image";
  if (["mp4", "mov", "webm", "mkv", "m4v"].includes(ext)) return "video";
  if (["mp3", "m4a", "ogg", "opus", "wav", "aac", "flac"].includes(ext)) return "audio";
  return "document";
}

export function normalizeMediaMimeType(rawMime: string, fileName = ""): string {
  const clean = rawMime.split(";")[0].trim().toLowerCase();
  if (clean && /^[a-z]+\/[a-z0-9.+-]+$/i.test(clean)) {
    return clean;
  }
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  const byExt: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    wav: "audio/wav",
    pdf: "application/pdf",
    txt: "text/plain",
    csv: "text/csv",
    json: "application/json",
    zip: "application/zip",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return byExt[ext] ?? "application/octet-stream";
}

export function validateClientMediaFile(file: { name: string; size: number; type: string }): {
  ok: true;
  mimeType: string;
  category: MediaCategory;
  safeName: string;
} | {
  ok: false;
  error: string;
} {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: `“${file.name || "File"}” is empty and cannot be sent.` };
  }
  if (file.size > MEDIA_LIMITS.maxFileBytes) {
    return { ok: false, error: `“${file.name || "File"}” exceeds the 50 MiB media size limit.` };
  }
  const mimeType = normalizeMediaMimeType(file.type, file.name);
  if (BLOCKED_MEDIA_MIME_TYPES.has(mimeType)) {
    return { ok: false, error: `File type (${mimeType}) is blocked for security reasons.` };
  }
  if (!/^(image|video|audio|application|text)\/[a-z0-9.+-]+$/i.test(mimeType)) {
    return { ok: false, error: `Unsupported file type (${mimeType}).` };
  }
  const safeName = (file.name || "attachment")
    .replace(/[\u0000-\u001f\u007f\\/]+/g, "_")
    .trim()
    .slice(0, 240) || "attachment";
  return {
    ok: true,
    mimeType,
    category: inferMediaCategoryFromMime(mimeType, safeName),
    safeName,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDurationMs(durationMs: number | null | undefined): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return "";
  const totalSec = Math.round(durationMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export async function computeBlobSha256Hex(blob: Blob): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("Web Crypto SHA-256 is unavailable in this environment.");
  }
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
