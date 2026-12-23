import type { User } from "firebase/auth";
import {
  computeBlobSha256Hex,
  MEDIA_LIMITS,
  validateClientMediaFile,
  type MediaCategory,
  type MediaDownloadJob,
  type MediaMessage,
  type MediaUploadJob,
} from "../domain/media";
import { activeFirebaseProjectId } from "../firebase/client";
import {
  addAndroidMediaTransferProgressListener,
  cancelAndroidMediaTransfer,
  convertAndroidFileSrc,
  downloadAndroidPresignedToLocal,
  isAndroidNative,
  syncAndroidMediaWorkerConfig,
  uploadAndroidPresignedPart,
} from "../native/android";
import { resolveMediaWorkerBaseUrl } from "./mediaConfig";
import { ensureMediaDeviceRegistered } from "./mediaDevice";
import {
  getLocalMediaEntry,
  saveLocalMediaBlob,
  type LocalMediaEntry,
} from "./mediaLocalStore";

export interface QueuedMediaInput {
  file?: File | Blob;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  caption?: string;
  sha256?: string;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  androidTempKey?: string;
  androidPreviewPath?: string;
}

interface InternalUploadTask {
  job: MediaUploadJob;
  input: QueuedMediaInput;
  user: User;
  abortController: AbortController | null;
  activeXhr: XMLHttpRequest | null;
  activeAndroidTransferId: string | null;
  mediaId?: string;
}

type UploadListener = (jobs: MediaUploadJob[]) => void;
type DownloadListener = (jobs: MediaDownloadJob[]) => void;
type LocalCacheListener = () => void;

const uploadTasks = new Map<string, InternalUploadTask>();
const uploadListeners = new Set<UploadListener>();
const downloadJobs = new Map<string, MediaDownloadJob>();
const downloadFlights = new Map<string, Promise<LocalMediaEntry>>();
const downloadListeners = new Set<DownloadListener>();
const localCacheListeners = new Set<LocalCacheListener>();

let uploadQueueRunning = false;
let androidListenerAttached = false;
const androidProgressCallbacks = new Map<string, (bytes: number, total: number) => void>();

function notifyUploads(): void {
  const snapshot = Array.from(uploadTasks.values()).map((t) => ({ ...t.job }));
  uploadListeners.forEach((fn) => fn(snapshot));
}

function notifyDownloads(): void {
  const snapshot = Array.from(downloadJobs.values()).map((j) => ({ ...j }));
  downloadListeners.forEach((fn) => fn(snapshot));
}

function notifyLocalCacheChanged(): void {
  localCacheListeners.forEach((fn) => fn());
}

async function ensureAndroidProgressBridge(): Promise<void> {
  if (!isAndroidNative() || androidListenerAttached) return;
  androidListenerAttached = true;
  await addAndroidMediaTransferProgressListener((event) => {
    const cb = androidProgressCallbacks.get(event.transferId);
    if (cb) cb(event.bytesTransferred, event.totalBytes);
  });
}

export function subscribeUploadJobs(listener: UploadListener): () => void {
  uploadListeners.add(listener);
  listener(Array.from(uploadTasks.values()).map((t) => ({ ...t.job })));
  return () => uploadListeners.delete(listener);
}

export function subscribeDownloadJobs(listener: DownloadListener): () => void {
  downloadListeners.add(listener);
  listener(Array.from(downloadJobs.values()).map((j) => ({ ...j })));
  return () => downloadListeners.delete(listener);
}

export function subscribeLocalMediaUpdates(listener: LocalCacheListener): () => void {
  localCacheListeners.add(listener);
  return () => localCacheListeners.delete(listener);
}

function makeLocalId(): string {
  return `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function probeMediaDimensions(
  file: Blob,
  category: MediaCategory,
): Promise<{ width: number | null; height: number | null; durationMs: number | null }> {
  if (typeof document === "undefined") return { width: null, height: null, durationMs: null };
  if (category === "image") {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const width = img.naturalWidth > 0 && img.naturalWidth <= 32768 ? img.naturalWidth : null;
        const height = img.naturalHeight > 0 && img.naturalHeight <= 32768 ? img.naturalHeight : null;
        URL.revokeObjectURL(url);
        resolve({ width, height, durationMs: null });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve({ width: null, height: null, durationMs: null });
      };
      img.src = url;
    });
  }
  if (category === "video" || category === "audio") {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const el = document.createElement(category === "video" ? "video" : "audio");
      el.preload = "metadata";
      const cleanup = () => URL.revokeObjectURL(url);
      const timer = window.setTimeout(() => {
        cleanup();
        resolve({ width: null, height: null, durationMs: null });
      }, 2000);
      el.onloadedmetadata = () => {
        window.clearTimeout(timer);
        const durationMs = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : null;
        const width = category === "video" && (el as HTMLVideoElement).videoWidth > 0 ? (el as HTMLVideoElement).videoWidth : null;
        const height = category === "video" && (el as HTMLVideoElement).videoHeight > 0 ? (el as HTMLVideoElement).videoHeight : null;
        cleanup();
        resolve({ width, height, durationMs });
      };
      el.onerror = () => {
        window.clearTimeout(timer);
        cleanup();
        resolve({ width: null, height: null, durationMs: null });
      };
      el.src = url;
    });
  }
  return { width: null, height: null, durationMs: null };
}

function xhrPutChunk(params: {
  url: string;
  body: Blob;
  headers: Record<string, string>;
  onProgress: (loaded: number, total: number) => void;
  setActiveXhr: (xhr: XMLHttpRequest | null) => void;
}): Promise<{ eTag: string | null }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    params.setActiveXhr(xhr);
    xhr.open("PUT", params.url, true);
    for (const [k, v] of Object.entries(params.headers)) {
      if (k.toLowerCase() === "content-length") continue;
      xhr.setRequestHeader(k, v);
    }
    xhr.upload.onprogress = (event) => {
      params.onProgress(event.loaded, event.lengthComputable ? event.total : params.body.size);
    };
    xhr.onload = () => {
      params.setActiveXhr(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        const eTag = xhr.getResponseHeader("ETag") || xhr.getResponseHeader("etag");
        resolve({ eTag });
      } else {
        reject(new Error(`Storage upload returned HTTP ${xhr.status}.`));
      }
    };
    xhr.onerror = () => {
      params.setActiveXhr(null);
      reject(new Error("Network error uploading media to storage. Check connection or B2 bucket CORS."));
    };
    xhr.onabort = () => {
      params.setActiveXhr(null);
      reject(new Error("upload_cancelled"));
    };
    xhr.send(params.body);
  });
}

async function probeImageDimensions(file: Blob): Promise<{ width: number; height: number } | null> {
  if (typeof window === "undefined" || typeof Image === "undefined") return null;
  let objectUrl = "";
  try {
    objectUrl = URL.createObjectURL(file);
    return await new Promise<{ width: number; height: number } | null>((resolve) => {
      const img = new Image();
      const timer = window.setTimeout(() => resolve(null), 2000);
      img.onload = () => {
        window.clearTimeout(timer);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          resolve({ width: img.naturalWidth, height: img.naturalHeight });
        } else {
          resolve(null);
        }
      };
      img.onerror = () => {
        window.clearTimeout(timer);
        resolve(null);
      };
      img.src = objectUrl;
    });
  } catch {
    return null;
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

async function processNextUpload(): Promise<void> {
  if (uploadQueueRunning) return;
  uploadQueueRunning = true;
  try {
    while (true) {
      const next = Array.from(uploadTasks.values()).find((t) => t.job.status === "queued");
      if (!next) break;
      await executeUploadTask(next);
    }
  } finally {
    uploadQueueRunning = false;
  }
}

async function executeUploadTask(task: InternalUploadTask): Promise<void> {
  const baseUrl = resolveMediaWorkerBaseUrl();
  if (!baseUrl) {
    task.job.status = "failed";
    task.job.errorMessage = "Media upload service URL is not configured (VITE_MEDIA_WORKER_URL).";
    notifyUploads();
    return;
  }

  try {
    await ensureAndroidProgressBridge();
    task.abortController = new AbortController();
    task.job.status = "hashing";
    task.job.errorMessage = undefined;
    notifyUploads();

    const { deviceId } = await ensureMediaDeviceRegistered(task.user);
    if (isAndroidNative()) {
      void syncAndroidMediaWorkerConfig({
        mediaWorkerUrl: baseUrl,
        firebaseProjectId: activeFirebaseProjectId,
        uid: task.user.uid,
        deviceId,
      });
    }

    const sha256 = task.input.sha256
      ?? (task.input.file ? await computeBlobSha256Hex(task.input.file) : "");
    if (!sha256) {
      throw new Error("Could not verify local file digest before upload.");
    }
    task.job.sha256 = sha256;

    if (task.input.file && (task.job.width == null || task.job.height == null || task.job.durationMs == null)) {
      const dims = await probeMediaDimensions(task.input.file, task.job.mediaCategory);
      task.job.width = task.job.width ?? dims.width;
      task.job.height = task.job.height ?? dims.height;
      task.job.durationMs = task.job.durationMs ?? dims.durationMs;
    }

    if ((task.job.status as string) === "cancelled") return;

    task.job.status = "uploading";
    notifyUploads();

    const idToken = await task.user.getIdToken();
    let mediaId = task.mediaId;
    let mode: "single_put" | "multipart" = task.job.sizeBytes > MEDIA_LIMITS.chunkBytes ? "multipart" : "single_put";
    let partCount = task.job.partCount;
    let chunkBytes: number = MEDIA_LIMITS.chunkBytes;
    let uploadUrl = "";
    let requiredHeaders: Record<string, string> = {};
    const uploadedPartTags = new Map<number, string>();

    // Resume interrupted multipart upload if we already have a mediaId
    if (mediaId && mode === "multipart") {
      const stRes = await fetch(
        `${baseUrl}/api/media/upload/status?conversationId=${encodeURIComponent(task.job.conversationId)}&mediaId=${encodeURIComponent(mediaId)}`,
        { headers: { Authorization: `Bearer ${idToken}` } },
      );
      if (stRes.ok) {
        const stJson = (await stRes.json()) as {
          status: string;
          partCount: number;
          uploadedParts: Array<{ partNumber: number; eTag: string; size: number }>;
        };
        if (stJson.status === "uploading") {
          partCount = stJson.partCount;
          for (const p of stJson.uploadedParts ?? []) {
            uploadedPartTags.set(p.partNumber, p.eTag);
          }
          task.job.completedParts = uploadedPartTags.size;
        } else {
          mediaId = undefined;
        }
      } else {
        mediaId = undefined;
      }
    }

    if (!mediaId) {
      if (
        task.job.mediaCategory === "image"
        && (!task.job.width || !task.job.height)
        && task.input.file
      ) {
        const dims = await probeImageDimensions(task.input.file);
        if (dims) {
          task.job.width = dims.width;
          task.job.height = dims.height;
        }
      }
      const initRes = await fetch(`${baseUrl}/api/media/upload/init`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
        },
        signal: task.abortController.signal,
        body: JSON.stringify({
          conversationId: task.job.conversationId,
          originDeviceId: deviceId,
          encryptionMode: "transport-tls-sse-b2",
          mediaCategory: task.job.mediaCategory,
          mimeType: task.job.mimeType,
          mediaMetadata: {
            fileName: task.job.fileName,
            mimeType: task.job.mimeType,
            ...(task.job.caption ? { caption: task.job.caption } : {}),
          },
          durationMs: task.job.durationMs ?? undefined,
          width: task.job.width ?? undefined,
          height: task.job.height ?? undefined,
          plaintextSizeBytes: task.job.sizeBytes,
          encryptedSizeBytes: task.job.sizeBytes,
          ciphertextSha256: sha256,
          plaintextSha256: sha256,
          encryption: {
            version: "cadux-media-transport-v1",
            payloadCipher: "NONE-HTTPS-SSE-B2",
            keyWrapAlg: "NONE",
            baseNonceB64: "",
          },
        }),
      });
      if (!initRes.ok) {
        const errBody = (await initRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Upload initialization failed (${initRes.status}).`);
      }
      const initJson = (await initRes.json()) as {
        mediaId: string;
        mode: "single_put" | "multipart";
        partCount: number;
        chunkBytes: number;
        uploadUrl: string;
        requiredHeaders?: Record<string, string>;
      };
      mediaId = initJson.mediaId;
      mode = initJson.mode;
      partCount = initJson.partCount;
      chunkBytes = initJson.chunkBytes;
      uploadUrl = initJson.uploadUrl;
      requiredHeaders = initJson.requiredHeaders ?? {};
      task.mediaId = mediaId;
      task.job.mediaId = mediaId;
      task.job.partCount = partCount;
      notifyUploads();
    }

    let singlePutETag: string | null = null;
    if (mode === "single_put") {
      if (isAndroidNative() && task.input.androidTempKey) {
        const transferId = `${task.job.localId}:single`;
        task.activeAndroidTransferId = transferId;
        androidProgressCallbacks.set(transferId, (loaded, total) => {
          task.job.progress = Math.min(99, Math.round((loaded / Math.max(1, total)) * 100));
          notifyUploads();
        });
        try {
          const res = await uploadAndroidPresignedPart({
            transferId,
            tempKey: task.input.androidTempKey,
            url: uploadUrl,
            offset: 0,
            length: task.job.sizeBytes,
            headers: requiredHeaders,
          });
          singlePutETag = res.eTag || null;
        } finally {
          androidProgressCallbacks.delete(transferId);
          task.activeAndroidTransferId = null;
        }
      } else if (task.input.file) {
        const putRes = await xhrPutChunk({
          url: uploadUrl,
          body: task.input.file,
          headers: requiredHeaders,
          onProgress: (loaded, total) => {
            task.job.progress = Math.min(99, Math.round((loaded / Math.max(1, total)) * 100));
            notifyUploads();
          },
          setActiveXhr: (xhr) => { task.activeXhr = xhr; },
        });
        singlePutETag = putRes.eTag;
      } else {
        throw new Error("Local file source missing for upload.");
      }
      task.job.completedParts = 1;
    } else {
      let bytesCompletedPrior = 0;
      for (const partNum of uploadedPartTags.keys()) {
        const start = (partNum - 1) * chunkBytes;
        const end = Math.min(task.job.sizeBytes, start + chunkBytes);
        bytesCompletedPrior += end - start;
      }

      for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
        if ((task.job.status as string) === "cancelled") throw new Error("upload_cancelled");
        if (uploadedPartTags.has(partNumber)) continue;

        const offset = (partNumber - 1) * chunkBytes;
        const end = Math.min(task.job.sizeBytes, offset + chunkBytes);
        const partLength = end - offset;

        let partUrl = partNumber === 1 && uploadUrl ? uploadUrl : "";
        if (!partUrl) {
          const freshToken = await task.user.getIdToken();
          const pRes = await fetch(`${baseUrl}/api/media/upload/part-url`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${freshToken}`,
              "Content-Type": "application/json",
            },
            signal: task.abortController.signal,
            body: JSON.stringify({
              conversationId: task.job.conversationId,
              mediaId,
              partNumber,
              contentLength: partLength,
            }),
          });
          if (!pRes.ok) {
            const errBody = (await pRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(errBody.error || `Failed to prepare chunk ${partNumber}.`);
          }
          partUrl = ((await pRes.json()) as { url: string }).url;
        }

        let partETag: string | null = null;
        if (isAndroidNative() && task.input.androidTempKey) {
          const transferId = `${task.job.localId}:part:${partNumber}`;
          task.activeAndroidTransferId = transferId;
          androidProgressCallbacks.set(transferId, (loaded) => {
            const totalDone = bytesCompletedPrior + loaded;
            task.job.progress = Math.min(99, Math.round((totalDone / Math.max(1, task.job.sizeBytes)) * 100));
            notifyUploads();
          });
          try {
            const up = await uploadAndroidPresignedPart({
              transferId,
              tempKey: task.input.androidTempKey,
              url: partUrl,
              offset,
              length: partLength,
            });
            partETag = up.eTag || null;
          } finally {
            androidProgressCallbacks.delete(transferId);
            task.activeAndroidTransferId = null;
          }
        } else if (task.input.file) {
          const slice = task.input.file.slice(offset, end);
          const up = await xhrPutChunk({
            url: partUrl,
            body: slice,
            headers: {},
            onProgress: (loaded) => {
              const totalDone = bytesCompletedPrior + loaded;
              task.job.progress = Math.min(99, Math.round((totalDone / Math.max(1, task.job.sizeBytes)) * 100));
              notifyUploads();
            },
            setActiveXhr: (xhr) => { task.activeXhr = xhr; },
          });
          partETag = up.eTag;
        }

        if (!partETag) {
          // Recover ETag via /upload/status when browser CORS does not expose ETag header
          const stRes = await fetch(
            `${baseUrl}/api/media/upload/status?conversationId=${encodeURIComponent(task.job.conversationId)}&mediaId=${encodeURIComponent(mediaId)}`,
            { headers: { Authorization: `Bearer ${await task.user.getIdToken()}` } },
          );
          if (stRes.ok) {
            const stJson = (await stRes.json()) as { uploadedParts?: Array<{ partNumber: number; eTag: string }> };
            partETag = stJson.uploadedParts?.find((p) => p.partNumber === partNumber)?.eTag ?? null;
          }
        }
        if (!partETag) {
          throw new Error(`Missing ETag confirmation for uploaded chunk ${partNumber}.`);
        }
        uploadedPartTags.set(partNumber, partETag);
        bytesCompletedPrior += partLength;
        task.job.completedParts = uploadedPartTags.size;
        task.job.progress = Math.min(99, Math.round((bytesCompletedPrior / Math.max(1, task.job.sizeBytes)) * 100));
        notifyUploads();
      }
    }

    task.job.status = "completing";
    task.job.progress = 99;
    notifyUploads();

    const completeToken = await task.user.getIdToken();
    const partsPayload = mode === "multipart"
      ? Array.from(uploadedPartTags.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([partNumber, eTag]) => ({ partNumber, eTag }))
      : undefined;

    const compRes = await fetch(`${baseUrl}/api/media/upload/complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${completeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        conversationId: task.job.conversationId,
        mediaId,
        ...(singlePutETag ? { eTag: singlePutETag } : {}),
        ...(partsPayload ? { parts: partsPayload } : {}),
      }),
    });
    if (!compRes.ok) {
      const errBody = (await compRes.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Failed to finalize media upload (${compRes.status}).`);
    }

    // Persist sender's own permanent local copy before removing upload job from queue
    if (task.input.file || task.input.androidTempKey) {
      await saveLocalMediaBlob({
        uid: task.user.uid,
        conversationId: task.job.conversationId,
        mediaId,
        fileName: task.job.fileName,
        mimeType: task.job.mimeType,
        mediaCategory: task.job.mediaCategory,
        sha256,
        caption: task.job.caption,
        blob: task.input.file ?? new Blob([]),
        androidTempKey: task.input.androidTempKey,
      }).catch(() => undefined);
      notifyLocalCacheChanged();
    }

    if (task.job.previewObjectUrl && task.job.previewObjectUrl.startsWith("blob:")) {
      URL.revokeObjectURL(task.job.previewObjectUrl);
    }
    uploadTasks.delete(task.job.localId);
    notifyUploads();
  } catch (err) {
    const message = err instanceof Error ? err.message : "Upload failed.";
    if ((task.job.status as string) === "cancelled" || message === "upload_cancelled") {
      if (task.mediaId) {
        const token = await task.user.getIdToken().catch(() => "");
        if (token) {
          await fetch(`${baseUrl}/api/media/upload/abort`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ conversationId: task.job.conversationId, mediaId: task.mediaId }),
          }).catch(() => undefined);
        }
      }
      if (task.job.previewObjectUrl && task.job.previewObjectUrl.startsWith("blob:")) {
        URL.revokeObjectURL(task.job.previewObjectUrl);
      }
      uploadTasks.delete(task.job.localId);
    } else {
      task.job.status = "failed";
      task.job.errorMessage = message;
    }
    notifyUploads();
  } finally {
    task.abortController = null;
    task.activeXhr = null;
    task.activeAndroidTransferId = null;
  }
}

export function enqueueMediaUpload(params: {
  user: User;
  conversationId: string;
  input: QueuedMediaInput;
}): MediaUploadJob {
  const valid = validateClientMediaFile({
    name: params.input.fileName,
    size: params.input.sizeBytes,
    type: params.input.mimeType,
  });
  if (!valid.ok) {
    throw new Error(valid.error);
  }
  const localId = makeLocalId();
  const partCount = Math.max(1, Math.ceil(params.input.sizeBytes / MEDIA_LIMITS.chunkBytes));
  const previewObjectUrl = params.input.androidPreviewPath
    ? convertAndroidFileSrc(params.input.androidPreviewPath)
    : params.input.file && (valid.category === "image" || valid.category === "video")
      ? URL.createObjectURL(params.input.file)
      : undefined;

  const job: MediaUploadJob = {
    localId,
    uid: params.user.uid,
    conversationId: params.conversationId,
    fileName: valid.safeName,
    mimeType: valid.mimeType,
    mediaCategory: valid.category,
    caption: params.input.caption?.trim() || undefined,
    sizeBytes: params.input.sizeBytes,
    sha256: params.input.sha256,
    width: params.input.width ?? null,
    height: params.input.height ?? null,
    durationMs: params.input.durationMs ?? null,
    partCount,
    completedParts: 0,
    progress: 0,
    status: "queued",
    createdAtMs: Date.now(),
    previewObjectUrl,
  };

  uploadTasks.set(localId, {
    job,
    input: params.input,
    user: params.user,
    abortController: null,
    activeXhr: null,
    activeAndroidTransferId: null,
  });
  notifyUploads();
  void processNextUpload();
  return { ...job };
}

export function retryMediaUpload(localId: string): void {
  const task = uploadTasks.get(localId);
  if (!task || (task.job.status !== "failed" && task.job.status !== "cancelled")) return;
  task.job.status = "queued";
  task.job.errorMessage = undefined;
  notifyUploads();
  void processNextUpload();
}

export function cancelMediaUpload(localId: string): void {
  const task = uploadTasks.get(localId);
  if (!task) return;
  task.job.status = "cancelled";
  task.abortController?.abort();
  task.activeXhr?.abort();
  if (task.activeAndroidTransferId) {
    void cancelAndroidMediaTransfer(task.activeAndroidTransferId);
  }
  if (!uploadQueueRunning || task.job.status === "cancelled") {
    if (task.mediaId) {
      const baseUrl = resolveMediaWorkerBaseUrl();
      if (baseUrl) {
        void task.user.getIdToken().then((token) =>
          fetch(`${baseUrl}/api/media/upload/abort`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ conversationId: task.job.conversationId, mediaId: task.mediaId }),
          }),
        ).catch(() => undefined);
      }
    }
    if (task.job.previewObjectUrl && task.job.previewObjectUrl.startsWith("blob:")) {
      URL.revokeObjectURL(task.job.previewObjectUrl);
    }
    uploadTasks.delete(localId);
  }
  notifyUploads();
}

export function dismissMediaUpload(localId: string): void {
  const task = uploadTasks.get(localId);
  if (!task) return;
  if (task.job.previewObjectUrl && task.job.previewObjectUrl.startsWith("blob:")) {
    URL.revokeObjectURL(task.job.previewObjectUrl);
  }
  uploadTasks.delete(localId);
  notifyUploads();
}

export async function enqueueMediaDownload(params: {
  user: User;
  media: MediaMessage;
}): Promise<LocalMediaEntry> {
  const { user, media } = params;
  const key = `${user.uid}:${media.conversationId}:${media.mediaId}`;

  const existingLocal = await getLocalMediaEntry(user.uid, media.conversationId, media.mediaId);
  if (existingLocal) return existingLocal;

  const existingFlight = downloadFlights.get(key);
  if (existingFlight) return existingFlight;

  const baseUrl = resolveMediaWorkerBaseUrl();
  if (!baseUrl) {
    throw new Error("Media download service URL is not configured.");
  }

  const job: MediaDownloadJob = {
    key,
    conversationId: media.conversationId,
    mediaId: media.mediaId,
    progress: 0,
    status: "queued",
  };
  downloadJobs.set(key, job);
  notifyDownloads();

  const task = (async () => {
    try {
      await ensureAndroidProgressBridge();
      const { deviceId } = await ensureMediaDeviceRegistered(user);
      const idToken = await user.getIdToken();

      const requestDownloadUrl = async () => fetch(`${baseUrl}/api/media/download/url`, {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: media.conversationId,
          mediaId: media.mediaId,
          deviceId,
        }),
      });

      let dlRes = await requestDownloadUrl();
      if (dlRes.status === 403 || dlRes.status === 404) {
        // Attempt direct transport-v1 claim for offline-registered / new devices
        const claimRes = await fetch(`${baseUrl}/api/media/claim-device`, {
          method: "POST",
          headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: media.conversationId,
            mediaId: media.mediaId,
            deviceId,
          }),
        });
        if (claimRes.ok) {
          dlRes = await requestDownloadUrl();
        }
      }

      if (!dlRes.ok) {
        const errBody = (await dlRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Media download unavailable (${dlRes.status}).`);
      }

      const dlJson = (await dlRes.json()) as {
        downloadUrl: string;
        encryptedSizeBytes: number;
        plaintextSha256: string;
        mediaCategory?: MediaCategory;
        mimeType?: string | null;
        mediaMetadata?: { fileName?: string; mimeType?: string; caption?: string } | null;
      };

      const fileName = dlJson.mediaMetadata?.fileName || media.mediaMetadata?.fileName || `media-${media.mediaId}`;
      const mimeType = dlJson.mediaMetadata?.mimeType || dlJson.mimeType || media.mimeType || "application/octet-stream";
      const mediaCategory = dlJson.mediaCategory || media.mediaCategory;
      const expectedSha = (dlJson.plaintextSha256 || media.plaintextSha256).toLowerCase();

      job.status = "downloading";
      notifyDownloads();

      let savedEntry: LocalMediaEntry;

      if (isAndroidNative()) {
        const transferId = `dl:${media.conversationId}:${media.mediaId}`;
        androidProgressCallbacks.set(transferId, (loaded, total) => {
          job.progress = Math.min(99, Math.round((loaded / Math.max(1, total || dlJson.encryptedSizeBytes)) * 100));
          notifyDownloads();
        });
        try {
          const nativeSaved = await downloadAndroidPresignedToLocal({
            transferId,
            uid: user.uid,
            conversationId: media.conversationId,
            mediaId: media.mediaId,
            url: dlJson.downloadUrl,
            expectedSha256: expectedSha,
            expectedSizeBytes: dlJson.encryptedSizeBytes || media.plaintextSizeBytes,
            fileName,
            mimeType,
            mediaCategory,
          });
          savedEntry = {
            key,
            uid: user.uid,
            conversationId: media.conversationId,
            mediaId: media.mediaId,
            fileName,
            mimeType,
            mediaCategory,
            sizeBytes: nativeSaved.sizeBytes,
            sha256: expectedSha,
            caption: dlJson.mediaMetadata?.caption || media.mediaMetadata?.caption,
            savedAtMs: Date.now(),
            previewUrl: convertAndroidFileSrc(nativeSaved.filePath),
            nativeFilePath: nativeSaved.filePath,
          };
        } finally {
          androidProgressCallbacks.delete(transferId);
        }
      } else {
        const fileRes = await fetch(dlJson.downloadUrl);
        if (!fileRes.ok) {
          throw new Error(`Storage download failed (${fileRes.status}).`);
        }
        const totalExpected = Number(fileRes.headers.get("Content-Length") || dlJson.encryptedSizeBytes || media.plaintextSizeBytes || 0);
        let blob: Blob;
        if (fileRes.body) {
          const reader = fileRes.body.getReader();
          const chunks: Uint8Array<ArrayBuffer>[] = [];
          let loaded = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
              copy.set(value);
              chunks.push(copy);
              loaded += value.byteLength;
              if (totalExpected > 0) {
                job.progress = Math.min(95, Math.round((loaded / totalExpected) * 100));
                notifyDownloads();
              }
            }
          }
          blob = new Blob(chunks, { type: mimeType });
        } else {
          blob = await fileRes.blob();
        }

        job.status = "verifying";
        job.progress = 96;
        notifyDownloads();

        const actualSha = (await computeBlobSha256Hex(blob)).toLowerCase();
        if (expectedSha && actualSha !== expectedSha) {
          throw new Error("Downloaded media failed integrity verification.");
        }

        job.status = "saving";
        job.progress = 98;
        notifyDownloads();

        savedEntry = await saveLocalMediaBlob({
          uid: user.uid,
          conversationId: media.conversationId,
          mediaId: media.mediaId,
          fileName,
          mimeType,
          mediaCategory,
          sha256: actualSha,
          caption: dlJson.mediaMetadata?.caption || media.mediaMetadata?.caption,
          blob,
        });
      }

      // Acknowledge ONLY after durable local storage has committed cleanly.
      await fetch(`${baseUrl}/api/media/ack`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await user.getIdToken()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          conversationId: media.conversationId,
          mediaId: media.mediaId,
          deviceId,
        }),
      }).catch(() => undefined);

      downloadJobs.delete(key);
      notifyDownloads();
      notifyLocalCacheChanged();
      return savedEntry;
    } catch (err) {
      job.status = "failed";
      job.errorMessage = err instanceof Error ? err.message : "Download failed.";
      notifyDownloads();
      throw err;
    } finally {
      downloadFlights.delete(key);
    }
  })();

  downloadFlights.set(key, task);
  return task;
}

export async function deleteMediaForEveryone(params: {
  user: User;
  conversationId: string;
  mediaId: string;
}): Promise<void> {
  const baseUrl = resolveMediaWorkerBaseUrl();
  if (!baseUrl) {
    throw new Error("Media service URL is not configured.");
  }
  const idToken = await params.user.getIdToken();
  const res = await fetch(`${baseUrl}/api/media/delete`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${idToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      conversationId: params.conversationId,
      mediaId: params.mediaId,
    }),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Could not delete media (${res.status}).`);
  }
}

export async function reconcilePendingConversationMedia(params: {
  user: User;
  mediaItems: MediaMessage[];
}): Promise<void> {
  if (!resolveMediaWorkerBaseUrl()) return;
  const nowMs = Date.now();
  for (const media of params.mediaItems) {
    if (media.status !== "available") continue;
    const expMs = media.expiresAt?.toMillis?.() ?? 0;
    if (expMs > 0 && nowMs >= expMs) continue;
    const local = await getLocalMediaEntry(params.user.uid, media.conversationId, media.mediaId);
    if (local) continue;
    const key = `${params.user.uid}:${media.conversationId}:${media.mediaId}`;
    const existingJob = downloadJobs.get(key);
    if (existingJob?.status === "failed") continue;
    void enqueueMediaDownload({ user: params.user, media }).catch(() => undefined);
  }
}
