export interface Env {
  B2_ENDPOINT: string;
  B2_BUCKET: string;
  B2_REGION: string;
  B2_PREFIX: string;

  FIREBASE_PROJECT_ID: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_LOCALHOST_ORIGINS?: string;
  ENFORCE_AUTH_REVOCATION_CHECK?: string;

  MEDIA_MAX_FILE_BYTES?: string;
  MEDIA_CHUNK_BYTES?: string;
  MEDIA_RETENTION_SECONDS?: string;
  MEDIA_UPLOAD_ABANDON_SECONDS?: string;
  MEDIA_DEVICE_STALE_SECONDS?: string;
  MEDIA_PRESIGN_UPLOAD_TTL_SECONDS?: string;
  MEDIA_PRESIGN_DOWNLOAD_TTL_SECONDS?: string;
  MEDIA_CRON_MAX_ITEMS_PER_PHASE?: string;
  MEDIA_CRON_SUBREQUEST_BUDGET?: string;

  // Worker secrets (never bundled or checked into source control)
  B2_APPLICATION_KEY_ID: string;
  B2_APPLICATION_KEY: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
}

export interface MediaLimits {
  maxFileBytes: number;
  chunkBytes: number;
  retentionSeconds: number;
  uploadAbandonSeconds: number;
  deviceStaleSeconds: number;
  presignUploadTtlSeconds: number;
  presignDownloadTtlSeconds: number;
  cronMaxItemsPerPhase: number;
  cronSubrequestBudget: number | null;
}

export type MediaCategory = "image" | "video" | "audio" | "document";

export interface ServiceAccountCredentials {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
  privateKeyId?: string;
}

export interface VerifiedFirebaseUser {
  uid: string;
  authTimeSec: number;
  issuedAtSec: number;
  expiresAtSec: number;
}

export interface PeerDeviceCertificate {
  version: "cadux-device-cert-v1";
  uid: string;
  targetHandle: string;
  identityKeyFingerprint: string;
  publicKeySpkiB64: string;
  keyVersion: number;
  signatureB64: string;
}

export interface WrappedMediaKeyEntry {
  keyVersion: number;
  ephemeralPubB64: string;
  wrappedFekB64: string;
}

export interface MediaEncryptionHeader {
  version: "cadux-media-e2ee-v1" | "cadux-media-transport-v1";
  payloadCipher: "AES-256-GCM-CHUNKED-V1" | "NONE-HTTPS-SSE-B2";
  keyWrapAlg: "ECDH-P256-HKDF-SHA256-AES256GCM" | "NONE";
  baseNonceB64: string;
}

export interface PlainMediaMetadata {
  fileName: string;
  mimeType: string;
  caption?: string;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
}

export interface MediaEncryptionEnvelope extends MediaEncryptionHeader {
  wrappedKeys: Map<string, WrappedMediaKeyEntry>;
}

export interface EncryptedMediaMetadata {
  ivB64: string;
  ciphertextB64: string;
}

export interface B2PresignedPartUrl {
  partNumber: number;
  url: string;
  expiresInSeconds: number;
}

export interface B2UploadedPartInfo {
  partNumber: number;
  eTag: string;
  size: number;
}

export interface B2DeleteResult {
  deletedVersions: number;
  hadObjects: boolean;
}

export interface WorkerDependencies {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  jwksOverride?: JsonWebKey[];
  b2Override?: import("./b2").B2StorageClient;
}
