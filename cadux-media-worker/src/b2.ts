import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  B2DeleteResult,
  B2PresignedPartUrl,
  B2UploadedPartInfo,
  Env,
} from "./types";

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_B2_PAGINATION_PAGES = 20;
const B2_MAX_RETRY_ATTEMPTS = 4;

export interface B2Config {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  applicationKeyId: string;
  applicationKey: string;
}

export interface B2StorageClient {
  readonly config: Pick<B2Config, "endpoint" | "bucket" | "region" | "prefix">;
  presignSinglePut(params: {
    objectKey: string;
    contentLength: number;
    expiresInSeconds: number;
  }): Promise<{ url: string; requiredHeaders: Record<string, string> }>;
  createMultipartUpload(params: { objectKey: string }): Promise<{ uploadId: string }>;
  presignUploadPart(params: {
    objectKey: string;
    uploadId: string;
    partNumber: number;
    contentLength?: number;
    expiresInSeconds: number;
  }): Promise<B2PresignedPartUrl>;
  listUploadedParts(params: {
    objectKey: string;
    uploadId: string;
  }): Promise<B2UploadedPartInfo[]>;
  completeMultipartUpload(params: {
    objectKey: string;
    uploadId: string;
    parts: Array<{ partNumber: number; eTag: string }>;
  }): Promise<{ eTag: string | null; versionId: string | null }>;
  abortMultipartUpload(params: { objectKey: string; uploadId: string }): Promise<void>;
  headObject(params: { objectKey: string; versionId?: string }): Promise<{
    exists: boolean;
    contentLength: number;
    eTag: string | null;
    versionId: string | null;
    serverSideEncryption: string | null;
  }>;
  presignDownload(params: {
    objectKey: string;
    versionId: string;
    expiresInSeconds: number;
  }): Promise<{ url: string }>;
  deleteObjectAllVersions(params: { objectKey: string }): Promise<B2DeleteResult>;
  checkBucketAccess(): Promise<boolean>;
}

export function normalizeETag(eTag: string | null | undefined): string | null {
  if (typeof eTag !== "string") return null;
  const clean = eTag.trim().replace(/^W\//i, "").replace(/^"+|"+$/g, "");
  return clean || null;
}

export function normalizeB2Prefix(rawPrefix: string | undefined): string {
  const clean = (rawPrefix ?? "tmp/").trim().replace(/^\/+/, "");
  if (!clean) return "tmp/";
  return clean.endsWith("/") ? clean : `${clean}/`;
}

export function buildMediaObjectKey(prefix: string, conversationId: string, mediaId: string): string {
  const safePrefix = normalizeB2Prefix(prefix);
  if (!SAFE_SEGMENT_PATTERN.test(conversationId)) {
    throw new Error("invalid_conversation_id");
  }
  if (!SAFE_SEGMENT_PATTERN.test(mediaId)) {
    throw new Error("invalid_media_id");
  }
  return `${safePrefix}${conversationId}/${mediaId}.bin`;
}

export function assertValidObjectKey(prefix: string, objectKey: string): string {
  const safePrefix = normalizeB2Prefix(prefix);
  const trimmed = objectKey.trim();
  if (!trimmed.startsWith(safePrefix) || trimmed.includes("..") || trimmed.includes("\\")) {
    throw new Error("invalid_object_key_prefix");
  }
  const rest = trimmed.slice(safePrefix.length);
  const segments = rest.split("/");
  if (segments.length !== 2) {
    throw new Error("invalid_object_key_structure");
  }
  const [convId, fileName] = segments;
  if (!SAFE_SEGMENT_PATTERN.test(convId) || !/^[A-Za-z0-9_-]{8,128}\.bin$/.test(fileName)) {
    throw new Error("invalid_object_key_segments");
  }
  return trimmed;
}

export function parseB2Config(env: Env): B2Config {
  const rawEndpoint = env.B2_ENDPOINT?.trim() ?? "";
  const bucket = env.B2_BUCKET?.trim() ?? "";
  const region = env.B2_REGION?.trim() ?? "";
  const prefix = normalizeB2Prefix(env.B2_PREFIX);
  const applicationKeyId = env.B2_APPLICATION_KEY_ID?.trim() ?? "";
  const applicationKey = env.B2_APPLICATION_KEY?.trim() ?? "";

  if (!rawEndpoint) {
    throw new Error("b2_endpoint_missing_or_insecure");
  }
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(rawEndpoint);
  } catch {
    throw new Error("b2_endpoint_invalid");
  }
  if (parsedEndpoint.protocol !== "https:" || parsedEndpoint.username || parsedEndpoint.password) {
    throw new Error("b2_endpoint_missing_or_insecure");
  }
  const endpoint = `${parsedEndpoint.origin}${parsedEndpoint.pathname}`.replace(/\/+$/, "");

  if (!bucket || !region) {
    throw new Error("b2_bucket_or_region_missing");
  }
  if (!applicationKeyId || !applicationKey) {
    throw new Error("b2_credentials_missing");
  }

  return {
    endpoint,
    bucket,
    region,
    prefix,
    applicationKeyId,
    applicationKey,
  };
}

function isNotFoundS3Error(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  const status = record.$metadata?.httpStatusCode;
  if (record.name === "NoSuchBucket" || record.Code === "NoSuchBucket") return false;
  return status === 404
    || record.name === "NotFound"
    || record.name === "NoSuchKey"
    || record.name === "NoSuchUpload"
    || record.name === "NoSuchVersion"
    || record.Code === "NoSuchKey"
    || record.Code === "NoSuchUpload"
    || record.Code === "NoSuchVersion";
}

export function createB2StorageClient(env: Env, onSubrequest?: () => void): B2StorageClient {
  const cfg = parseB2Config(env);

  // Backblaze B2 S3-compatible endpoint rejects AWS SDK v3.729+ automatic flexible
  // checksum query parameters on presigned URLs unless constrained to WHEN_REQUIRED.
  const s3 = new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true,
    maxAttempts: B2_MAX_RETRY_ATTEMPTS,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: cfg.applicationKeyId,
      secretAccessKey: cfg.applicationKey,
    },
  });

  const baseHandler = s3.config.requestHandler as {
    handle: (req: { method?: string; path?: string; headers?: Record<string, string> }, opts?: unknown) => Promise<{
      response: { statusCode: number; headers?: Record<string, string> };
    }>;
  };
  const origHandle = baseHandler.handle.bind(baseHandler);
  baseHandler.handle = async (req, opts) => {
    onSubrequest?.();
    const res = await origHandle(req, opts);
    if (res?.response?.statusCode >= 400 && res.response.statusCode !== 404) {
      const hdrs = res.response.headers ?? {};
      console.error(JSON.stringify({
        message: "b2_http_error",
        method: req.method ?? null,
        status: res.response.statusCode,
        server: hdrs.server ?? null,
        cfMitigated: hdrs["cf-mitigated"] ?? null,
        cfRay: hdrs["cf-ray"] ?? null,
        contentType: hdrs["content-type"] ?? null,
        responseHeaderKeys: Object.keys(hdrs),
        signedHeaders: req.headers?.authorization?.match(/SignedHeaders=([^,]+)/)?.[1] ?? null,
        reqHeaderKeys: Object.keys(req.headers ?? {}),
      }));
    }
    return res;
  };

  return {
    config: {
      endpoint: cfg.endpoint,
      bucket: cfg.bucket,
      region: cfg.region,
      prefix: cfg.prefix,
    },

    async presignSinglePut({ objectKey, contentLength, expiresInSeconds }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      const command = new PutObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        ContentLength: contentLength,
        ContentType: "application/octet-stream",
        ServerSideEncryption: "AES256",
      });
      const url = await getSignedUrl(s3, command, { expiresIn: expiresInSeconds });
      return {
        url,
        requiredHeaders: {
          "Content-Type": "application/octet-stream",
          "x-amz-server-side-encryption": "AES256",
        },
      };
    },

    async createMultipartUpload({ objectKey }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      const response = await s3.send(new CreateMultipartUploadCommand({
        Bucket: cfg.bucket,
        Key: key,
        ContentType: "application/octet-stream",
        ServerSideEncryption: "AES256",
      }));
      if (!response.UploadId) {
        throw new Error("b2_multipart_init_missing_upload_id");
      }
      return { uploadId: response.UploadId };
    },

    async presignUploadPart({ objectKey, uploadId, partNumber, contentLength, expiresInSeconds }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      const command = new UploadPartCommand({
        Bucket: cfg.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ...(typeof contentLength === "number" && contentLength > 0 ? { ContentLength: contentLength } : {}),
      });
      const url = await getSignedUrl(s3, command, { expiresIn: expiresInSeconds });
      return {
        partNumber,
        url,
        expiresInSeconds,
      };
    },

    async listUploadedParts({ objectKey, uploadId }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      const collected: B2UploadedPartInfo[] = [];
      let marker: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_B2_PAGINATION_PAGES; pageIndex += 1) {
        const page = await s3.send(new ListPartsCommand({
          Bucket: cfg.bucket,
          Key: key,
          UploadId: uploadId,
          MaxParts: 1000,
          ...(marker ? { PartNumberMarker: marker } : {}),
        }));
        for (const part of page.Parts ?? []) {
          if (typeof part.PartNumber === "number" && part.ETag) {
            collected.push({
              partNumber: part.PartNumber,
              eTag: part.ETag,
              size: Number(part.Size ?? 0),
            });
          }
        }
        if (!page.IsTruncated || !page.NextPartNumberMarker || page.NextPartNumberMarker === marker) {
          break;
        }
        marker = page.NextPartNumberMarker;
      }
      return collected.sort((a, b) => a.partNumber - b.partNumber);
    },

    async completeMultipartUpload({ objectKey, uploadId, parts }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      const response = await s3.send(new CompleteMultipartUploadCommand({
        Bucket: cfg.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sorted.map((p) => ({
            PartNumber: p.partNumber,
            ETag: p.eTag,
          })),
        },
      }));
      return {
        eTag: response.ETag ?? null,
        versionId: response.VersionId ?? null,
      };
    },

    async abortMultipartUpload({ objectKey, uploadId }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      try {
        await s3.send(new AbortMultipartUploadCommand({
          Bucket: cfg.bucket,
          Key: key,
          UploadId: uploadId,
        }));
      } catch (error) {
        if (!isNotFoundS3Error(error)) {
          throw error;
        }
      }
    },

    async headObject({ objectKey, versionId }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      // Sign HeadObject as a presigned URL (X-Amz-SignedHeaders=host only) because
      // Cloudflare Workers edge fetch() against Cloudflare-proxied B2 can strip or
      // alter SDK headers (like Range / amz-sdk-*) on cacheable HEAD/GET requests.
      const command = new HeadObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        ...(versionId ? { VersionId: versionId } : {}),
      });
      const signedHeadUrl = await getSignedUrl(s3, command, { expiresIn: 60 });
      let response: Response | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < B2_MAX_RETRY_ATTEMPTS; attempt += 1) {
        try {
          onSubrequest?.();
          response = await fetch(signedHeadUrl, { method: "HEAD" });
          if (response.status === 429 || response.status >= 500) {
            await response.body?.cancel?.().catch(() => undefined);
            if (attempt + 1 < B2_MAX_RETRY_ATTEMPTS) {
              await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
              continue;
            }
          }
          break;
        } catch (err) {
          lastErr = err;
          if (attempt + 1 < B2_MAX_RETRY_ATTEMPTS) {
            await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
          }
        }
      }
      if (!response) {
        throw lastErr instanceof Error ? lastErr : new Error("b2_head_request_failed");
      }
      try {
        await response.body?.cancel?.();
      } catch {
        // Ignore empty HEAD body cancel errors.
      }
      if (response.status === 404) {
        return {
          exists: false,
          contentLength: 0,
          eTag: null,
          versionId: null,
          serverSideEncryption: null,
        };
      }
      if (!response.ok) {
        console.error(JSON.stringify({
          message: "b2_presigned_head_error",
          status: response.status,
          server: response.headers.get("server"),
          cfRay: response.headers.get("cf-ray"),
        }));
        if (response.status === 403) {
          // Probe presigned GetObject (SignedHeaders=host, no Range) to either verify metadata
          // from headers + abort stream immediately, or capture B2 XML error message.
          const getCmd = new GetObjectCommand({
            Bucket: cfg.bucket,
            Key: key,
            ...(versionId ? { VersionId: versionId } : {}),
          });
          const signedGetUrl = await getSignedUrl(s3, getCmd, { expiresIn: 60 });
          onSubrequest?.();
          const getRes = await fetch(signedGetUrl, { method: "GET" });
          if (getRes.status === 404) {
            await getRes.body?.cancel?.().catch(() => undefined);
            return {
              exists: false,
              contentLength: 0,
              eTag: null,
              versionId: null,
              serverSideEncryption: null,
            };
          }
          if (getRes.ok) {
            const len = Number(getRes.headers.get("content-length") ?? 0);
            const eTag = getRes.headers.get("etag") ?? null;
            const verId = getRes.headers.get("x-amz-version-id") ?? null;
            const sse = getRes.headers.get("x-amz-server-side-encryption") ?? null;
            await getRes.body?.cancel?.().catch(() => undefined);
            return {
              exists: true,
              contentLength: Number.isFinite(len) ? len : 0,
              eTag,
              versionId: verId,
              serverSideEncryption: sse,
            };
          }
          const errXml = (await getRes.text().catch(() => "")).slice(0, 400);
          console.error(JSON.stringify({
            message: "b2_presigned_get_fallback_error",
            status: getRes.status,
            errXml,
          }));
        }
        throw new Error(`b2_head_failed_http_${response.status}`);
      }
      return {
        exists: true,
        contentLength: Number(response.headers.get("content-length") ?? 0),
        eTag: response.headers.get("etag") ?? null,
        versionId: response.headers.get("x-amz-version-id") ?? null,
        serverSideEncryption: response.headers.get("x-amz-server-side-encryption") ?? null,
      };
    },

    async presignDownload({ objectKey, versionId, expiresInSeconds }) {
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      const pinnedVersionId = typeof versionId === "string" ? versionId.trim() : "";
      if (!pinnedVersionId) {
        throw new Error("missing_b2_version_id");
      }
      const command = new GetObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        VersionId: pinnedVersionId,
        ResponseContentType: "application/octet-stream",
        ResponseContentDisposition: "attachment",
      });
      const url = await getSignedUrl(s3, command, { expiresIn: expiresInSeconds });
      return { url };
    },

    async deleteObjectAllVersions({ objectKey }) {
      // Backblaze B2 buckets keep file versions when DeleteObject is called without
      // a VersionId. Enumerate all versions + delete markers for the exact key
      // and hard-delete them with DeleteObjects. Avoid bare DeleteObject when no
      // versions exist so empty delete markers are not created on versioned buckets.
      const key = assertValidObjectKey(cfg.prefix, objectKey);
      const targets: Array<{ Key: string; VersionId?: string }> = [];
      let keyMarker: string | undefined;
      let versionIdMarker: string | undefined;

      for (let pageIndex = 0; pageIndex < MAX_B2_PAGINATION_PAGES; pageIndex += 1) {
        const page = await s3.send(new ListObjectVersionsCommand({
          Bucket: cfg.bucket,
          Prefix: key,
          ...(keyMarker ? { KeyMarker: keyMarker } : {}),
          ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
        }));

        for (const ver of page.Versions ?? []) {
          if (ver.Key === key) {
            targets.push(ver.VersionId ? { Key: key, VersionId: ver.VersionId } : { Key: key });
          }
        }
        for (const dm of page.DeleteMarkers ?? []) {
          if (dm.Key === key && dm.VersionId) {
            targets.push({ Key: key, VersionId: dm.VersionId });
          }
        }
        const nextKey = page.NextKeyMarker;
        const nextVer = page.NextVersionIdMarker;
        if (!page.IsTruncated || !nextKey || (nextKey === keyMarker && nextVer === versionIdMarker)) {
          break;
        }
        keyMarker = nextKey;
        versionIdMarker = nextVer;
      }

      if (targets.length === 0) {
        return { deletedVersions: 0, hadObjects: false };
      }

      let deletedCount = 0;
      for (let i = 0; i < targets.length; i += 1000) {
        const slice = targets.slice(i, i + 1000);
        const result = await s3.send(new DeleteObjectsCommand({
          Bucket: cfg.bucket,
          Delete: {
            Objects: slice,
            Quiet: false,
          },
        }));
        if (result.Errors && result.Errors.length > 0) {
          const first = result.Errors[0];
          throw new Error(`b2_delete_version_failed:${first.Code ?? "unknown"}`);
        }
        deletedCount += result.Deleted?.length ?? slice.length;
      }

      return { deletedVersions: deletedCount, hadObjects: true };
    },

    async checkBucketAccess() {
      // Uses ListObjectsV2 scoped to cfg.prefix (requires listFiles only) rather
      // than HeadBucket so prefix-restricted B2 Application Keys succeed cleanly.
      await s3.send(new ListObjectsV2Command({
        Bucket: cfg.bucket,
        Prefix: cfg.prefix,
        MaxKeys: 1,
      }));
      return true;
    },
  };
}
