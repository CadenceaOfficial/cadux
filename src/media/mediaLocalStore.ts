import type { MediaCategory } from "../domain/media";
import {
  convertAndroidFileSrc,
  deleteAndroidLocalMedia,
  getAndroidLocalMediaInfo,
  isAndroidNative,
  listAndroidLocalMedia,
  openAndroidMediaExternally,
  saveAndroidBase64ToLocalStore,
  saveAndroidMediaToDownloads,
  saveAndroidUploadedTempToLocalStore,
} from "../native/android";

export interface LocalMediaEntry {
  key: string;
  uid: string;
  conversationId: string;
  mediaId: string;
  fileName: string;
  mimeType: string;
  mediaCategory: MediaCategory;
  sizeBytes: number;
  sha256: string;
  caption?: string;
  savedAtMs: number;
  previewUrl: string;
  blob?: Blob;
  nativeFilePath?: string;
}

interface StoredIdbRecord {
  key: string;
  uid: string;
  conversationId: string;
  mediaId: string;
  fileName: string;
  mimeType: string;
  mediaCategory: MediaCategory;
  sizeBytes: number;
  sha256: string;
  caption?: string;
  savedAtMs: number;
  blob: Blob;
}

const DB_NAME = "cadux-media-local-db";
const DB_VERSION = 1;
const STORE_FILES = "mediaFiles";

const activeObjectUrls = new Map<string, { url: string; sizeBytes: number }>();

function makeMediaKey(uid: string, conversationId: string, mediaId: string): string {
  return `${uid}:${conversationId}:${mediaId}`;
}

function openMediaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable for local media storage."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_FILES)) {
        const store = db.createObjectStore(STORE_FILES, { keyPath: "key" });
        store.createIndex("byUid", "uid", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open local media IndexedDB."));
  });
}

function getOrCreateObjectUrl(key: string, blob: Blob): string {
  const existing = activeObjectUrls.get(key);
  if (existing) return existing.url;
  const url = URL.createObjectURL(blob);
  activeObjectUrls.set(key, { url, sizeBytes: blob.size });
  return url;
}

function revokeObjectUrl(key: string): void {
  const existing = activeObjectUrls.get(key);
  if (existing) {
    URL.revokeObjectURL(existing.url);
    activeObjectUrls.delete(key);
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function saveLocalMediaBlob(params: {
  uid: string;
  conversationId: string;
  mediaId: string;
  fileName: string;
  mimeType: string;
  mediaCategory: MediaCategory;
  sha256: string;
  caption?: string;
  blob: Blob;
  androidTempKey?: string;
}): Promise<LocalMediaEntry> {
  const key = makeMediaKey(params.uid, params.conversationId, params.mediaId);
  const nowMs = Date.now();

  if (isAndroidNative()) {
    if (params.androidTempKey) {
      const saved = await saveAndroidUploadedTempToLocalStore({
        uid: params.uid,
        conversationId: params.conversationId,
        mediaId: params.mediaId,
        tempKey: params.androidTempKey,
        fileName: params.fileName,
        mimeType: params.mimeType,
        mediaCategory: params.mediaCategory,
        sha256: params.sha256,
      });
      if (saved?.filePath) {
        return {
          key,
          uid: params.uid,
          conversationId: params.conversationId,
          mediaId: params.mediaId,
          fileName: params.fileName,
          mimeType: params.mimeType,
          mediaCategory: params.mediaCategory,
          sizeBytes: saved.sizeBytes,
          sha256: params.sha256,
          caption: params.caption,
          savedAtMs: nowMs,
          previewUrl: convertAndroidFileSrc(saved.filePath),
          nativeFilePath: saved.filePath,
        };
      }
    } else {
      const base64Data = await blobToBase64(params.blob);
      const saved = await saveAndroidBase64ToLocalStore({
        uid: params.uid,
        conversationId: params.conversationId,
        mediaId: params.mediaId,
        base64Data,
        fileName: params.fileName,
        mimeType: params.mimeType,
        mediaCategory: params.mediaCategory,
        sha256: params.sha256,
      });
      if (saved?.filePath) {
        return {
          key,
          uid: params.uid,
          conversationId: params.conversationId,
          mediaId: params.mediaId,
          fileName: params.fileName,
          mimeType: params.mimeType,
          mediaCategory: params.mediaCategory,
          sizeBytes: saved.sizeBytes,
          sha256: params.sha256,
          caption: params.caption,
          savedAtMs: nowMs,
          previewUrl: convertAndroidFileSrc(saved.filePath),
          nativeFilePath: saved.filePath,
        };
      }
    }
  }

  const record: StoredIdbRecord = {
    key,
    uid: params.uid,
    conversationId: params.conversationId,
    mediaId: params.mediaId,
    fileName: params.fileName,
    mimeType: params.mimeType,
    mediaCategory: params.mediaCategory,
    sizeBytes: params.blob.size,
    sha256: params.sha256,
    caption: params.caption,
    savedAtMs: nowMs,
    blob: params.blob,
  };

  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_FILES, "readwrite");
    tx.objectStore(STORE_FILES).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Could not store media locally."));
  });

  revokeObjectUrl(key);
  const previewUrl = getOrCreateObjectUrl(key, params.blob);
  return {
    ...record,
    previewUrl,
  };
}

export async function getLocalMediaEntry(
  uid: string,
  conversationId: string,
  mediaId: string,
): Promise<LocalMediaEntry | null> {
  const key = makeMediaKey(uid, conversationId, mediaId);

  if (isAndroidNative()) {
    const info = await getAndroidLocalMediaInfo({ uid, conversationId, mediaId });
    if (info?.exists && info.filePath) {
      return {
        key,
        uid,
        conversationId,
        mediaId,
        fileName: info.fileName ?? "attachment",
        mimeType: info.mimeType ?? "application/octet-stream",
        mediaCategory: (info.mediaCategory as MediaCategory) ?? "document",
        sizeBytes: info.sizeBytes ?? 0,
        sha256: "",
        savedAtMs: Date.now(),
        previewUrl: convertAndroidFileSrc(info.filePath),
        nativeFilePath: info.filePath,
      };
    }
  }

  try {
    const db = await openMediaDb();
    const rec = await new Promise<StoredIdbRecord | null>((resolve) => {
      const tx = db.transaction(STORE_FILES, "readonly");
      const req = tx.objectStore(STORE_FILES).get(key);
      req.onsuccess = () => resolve((req.result as StoredIdbRecord | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
    if (!rec) return null;
    return {
      ...rec,
      previewUrl: getOrCreateObjectUrl(key, rec.blob),
    };
  } catch {
    return null;
  }
}

export async function listAllLocalMediaForUser(uid: string): Promise<LocalMediaEntry[]> {
  if (isAndroidNative()) {
    const entries = await listAndroidLocalMedia(uid);
    return entries.map((item) => ({
      key: makeMediaKey(item.uid, item.conversationId, item.mediaId),
      uid: item.uid,
      conversationId: item.conversationId,
      mediaId: item.mediaId,
      fileName: item.fileName,
      mimeType: item.mimeType,
      mediaCategory: item.mediaCategory as MediaCategory,
      sizeBytes: item.sizeBytes,
      sha256: item.sha256,
      savedAtMs: item.savedAtMs,
      previewUrl: convertAndroidFileSrc(item.filePath),
      nativeFilePath: item.filePath,
    }));
  }
  try {
    const db = await openMediaDb();
    const rows = await new Promise<StoredIdbRecord[]>((resolve) => {
      const tx = db.transaction(STORE_FILES, "readonly");
      const idx = tx.objectStore(STORE_FILES).index("byUid");
      const req = idx.getAll(uid);
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as StoredIdbRecord[]) : []);
      req.onerror = () => resolve([]);
    });
    return rows
      .sort((a, b) => b.savedAtMs - a.savedAtMs)
      .map((rec) => ({
        ...rec,
        previewUrl: getOrCreateObjectUrl(rec.key, rec.blob),
      }));
  } catch {
    return [];
  }
}

export async function deleteLocalMediaEntry(
  uid: string,
  conversationId: string,
  mediaId: string,
): Promise<void> {
  const key = makeMediaKey(uid, conversationId, mediaId);
  revokeObjectUrl(key);
  if (isAndroidNative()) {
    await deleteAndroidLocalMedia({ uid, conversationId, mediaId });
  }
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_FILES, "readwrite");
      tx.objectStore(STORE_FILES).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore IDB absence.
  }
}

export async function saveOrOpenDownloadedMedia(entry: {
  uid: string;
  conversationId: string;
  mediaId: string;
  fileName: string;
  mimeType: string;
  previewUrl: string;
  blob?: Blob;
  openExternally?: boolean;
}): Promise<void> {
  if (isAndroidNative()) {
    if (entry.openExternally) {
      await openAndroidMediaExternally({
        uid: entry.uid,
        conversationId: entry.conversationId,
        mediaId: entry.mediaId,
        fileName: entry.fileName,
        mimeType: entry.mimeType,
      });
      return;
    }
    const saved = await saveAndroidMediaToDownloads({
      uid: entry.uid,
      conversationId: entry.conversationId,
      mediaId: entry.mediaId,
      fileName: entry.fileName,
      mimeType: entry.mimeType,
    });
    if (!saved) {
      throw new Error("Could not save media to Downloads.");
    }
    return;
  }

  const link = document.createElement("a");
  const url = entry.blob ? URL.createObjectURL(entry.blob) : entry.previewUrl;
  link.href = url;
  link.download = entry.fileName || "download";
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  if (entry.blob) {
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}
