import { sha256Hex } from "./backupCrypto";
import type {
  BackupCheckpoint,
  BackupIndexV1,
  DriveStorageQuota,
  MediaBackupCategory,
} from "./backupTypes";
import { DriveAuthExpiredError, getValidDriveAccessToken, isDriveEmulatorSandboxMode } from "./googleDriveAuth";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const ROOT_FOLDER_NAME = "CADUX Backups";
const INDEX_FILE_NAME = "cadux-backup-index.json";
const RESUMABLE_CHUNK_SIZE = 256 * 1024;
const SANDBOX_STORAGE_PREFIX = "cadux:drive-sandbox:v1:";

export interface DriveFolderTree {
  rootFolderId: string;
  chatBackupsFolderId: string;
  dateFolderId: string;
  dateFolderName: string;
  mediaFolderId: string;
  mediaSubfolders: Record<MediaBackupCategory, string>;
}

export interface DriveUploadedFile {
  id: string;
  name: string;
  sizeBytes: number;
  sha256?: string;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  trashed: boolean;
  sizeBytes: number;
  mimeType: string;
}

export interface DriveTransport {
  readonly mode: "google-oauth" | "emulator-sandbox";
  getAboutInfo(): Promise<{ email: string | null; name: string | null; quota: DriveStorageQuota | null }>;
  ensureBackupFolderTree(dateFolderName: string): Promise<DriveFolderTree>;
  readBackupIndex(rootFolderId: string, uid: string): Promise<BackupIndexV1>;
  writeBackupIndex(rootFolderId: string, index: BackupIndexV1): Promise<string>;
  uploadResumable(options: {
    parentId: string;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
    existingFileId?: string;
    appProperties?: Record<string, string>;
    checkpoint?: BackupCheckpoint;
    onProgress?: (uploadedBytes: number, totalBytes: number, sessionUri?: string) => void;
  }): Promise<DriveUploadedFile>;
  downloadFileBytes(fileId: string): Promise<Uint8Array>;
  verifyFileExists(fileId: string): Promise<DriveFileMeta | null>;
  deleteFile(fileId: string): Promise<void>;
}

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit,
  maxAttempts = 3,
): Promise<Response> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(input, init);
      if (response.status === 401) {
        throw new DriveAuthExpiredError();
      }
      if (response.status === 403) {
        const text = await response.clone().text().catch(() => "");
        if (text.includes("insufficientPermissions") || text.includes("authError") || text.includes("invalid_token")) {
          throw new DriveAuthExpiredError();
        }
      }
      if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
        await sleep(300 * 2 ** (attempt - 1));
        continue;
      }
      return response;
    } catch (error) {
      if (error instanceof DriveAuthExpiredError) throw error;
      lastError = error;
      if (attempt < maxAttempts) {
        await sleep(300 * 2 ** (attempt - 1));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Google Drive request failed after retries.");
}

export class GoogleDriveHttpTransport implements DriveTransport {
  readonly mode = "google-oauth" as const;
  private readonly getToken: () => Promise<string>;

  constructor(getToken: () => Promise<string>) {
    this.getToken = getToken;
  }

  private async authHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const token = await this.getToken();
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  async getAboutInfo(): Promise<{ email: string | null; name: string | null; quota: DriveStorageQuota | null }> {
    const headers = await this.authHeaders();
    const res = await fetchWithRetry(
      `${DRIVE_API_BASE}/about?fields=user(emailAddress,displayName),storageQuota(limit,usage,usageInDrive)`,
      { headers },
    );
    if (!res.ok) {
      return { email: null, name: null, quota: null };
    }
    const payload = (await res.json()) as {
      user?: { emailAddress?: string; displayName?: string };
      storageQuota?: { limit?: string; usage?: string; usageInDrive?: string };
    };
    const parseOptNum = (raw?: string): number | null => {
      if (!raw) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    return {
      email: payload.user?.emailAddress ?? null,
      name: payload.user?.displayName ?? null,
      quota: payload.storageQuota
        ? {
            limitBytes: parseOptNum(payload.storageQuota.limit),
            usageBytes: parseOptNum(payload.storageQuota.usage),
            usageInDriveBytes: parseOptNum(payload.storageQuota.usageInDrive),
          }
        : null,
    };
  }

  private async findOrCreateFolder(
    name: string,
    parentId: string | null,
    appProperties?: Record<string, string>,
  ): Promise<string> {
    const headers = await this.authHeaders();
    const parentClause = parentId
      ? `'${escapeDriveQueryValue(parentId)}' in parents`
      : `'root' in parents`;
    const q = `name='${escapeDriveQueryValue(name)}' and mimeType='${FOLDER_MIME}' and trashed=false and ${parentClause}`;
    const listUrl = `${DRIVE_API_BASE}/files?spaces=drive&fields=files(id,name)&q=${encodeURIComponent(q)}&pageSize=10`;
    const listRes = await fetchWithRetry(listUrl, { headers });
    if (listRes.ok) {
      const data = (await listRes.json()) as { files?: Array<{ id: string }> };
      if (data.files && data.files.length > 0 && data.files[0]?.id) {
        return data.files[0].id;
      }
    }

    const createHeaders = await this.authHeaders({ "Content-Type": "application/json" });
    const createRes = await fetchWithRetry(`${DRIVE_API_BASE}/files?fields=id`, {
      method: "POST",
      headers: createHeaders,
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        ...(parentId ? { parents: [parentId] } : {}),
        ...(appProperties ? { appProperties } : {}),
      }),
    });
    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => "");
      throw new Error(`Could not create Drive folder "${name}" (${createRes.status}): ${errText.slice(0, 140)}`);
    }
    const created = (await createRes.json()) as { id?: string };
    if (!created.id) throw new Error(`Google Drive did not return folder ID for "${name}".`);
    return created.id;
  }

  async ensureBackupFolderTree(dateFolderName: string): Promise<DriveFolderTree> {
    const rootFolderId = await this.findOrCreateFolder(ROOT_FOLDER_NAME, null, { caduxRole: "root" });
    const [chatBackupsFolderId, mediaFolderId] = await Promise.all([
      this.findOrCreateFolder("Chat Backups", rootFolderId, { caduxRole: "chat-backups" }),
      this.findOrCreateFolder("Media", rootFolderId, { caduxRole: "media" }),
    ]);
    const [dateFolderId, imagesId, videosId, attachmentsId] = await Promise.all([
      this.findOrCreateFolder(dateFolderName, chatBackupsFolderId),
      this.findOrCreateFolder("Images", mediaFolderId),
      this.findOrCreateFolder("Videos", mediaFolderId),
      this.findOrCreateFolder("Attachments", mediaFolderId),
    ]);
    return {
      rootFolderId,
      chatBackupsFolderId,
      dateFolderId,
      dateFolderName,
      mediaFolderId,
      mediaSubfolders: {
        Images: imagesId,
        Videos: videosId,
        Attachments: attachmentsId,
      },
    };
  }

  private async findFileInParent(parentId: string, name: string): Promise<string | null> {
    const headers = await this.authHeaders();
    const q = `name='${escapeDriveQueryValue(name)}' and '${escapeDriveQueryValue(parentId)}' in parents and trashed=false`;
    const res = await fetchWithRetry(
      `${DRIVE_API_BASE}/files?spaces=drive&fields=files(id)&q=${encodeURIComponent(q)}&pageSize=1`,
      { headers },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { files?: Array<{ id: string }> };
    return data.files?.[0]?.id ?? null;
  }

  async readBackupIndex(rootFolderId: string, uid: string): Promise<BackupIndexV1> {
    const existingId = await this.findFileInParent(rootFolderId, INDEX_FILE_NAME);
    if (!existingId) {
      return {
        indexVersion: 1,
        ownerUid: uid,
        updatedAtIso: new Date().toISOString(),
        latestBackupId: null,
        lastSuccessfulBackupMs: null,
        mediaBySha256: {},
        backups: [],
      };
    }
    const bytes = await this.downloadFileBytes(existingId);
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<BackupIndexV1>;
      return {
        indexVersion: 1,
        ownerUid: typeof parsed.ownerUid === "string" ? parsed.ownerUid : uid,
        updatedAtIso: typeof parsed.updatedAtIso === "string" ? parsed.updatedAtIso : new Date().toISOString(),
        latestBackupId: typeof parsed.latestBackupId === "string" ? parsed.latestBackupId : null,
        lastSuccessfulBackupMs: typeof parsed.lastSuccessfulBackupMs === "number" ? parsed.lastSuccessfulBackupMs : null,
        mediaBySha256: parsed.mediaBySha256 && typeof parsed.mediaBySha256 === "object" ? parsed.mediaBySha256 : {},
        backups: Array.isArray(parsed.backups) ? parsed.backups : [],
      };
    } catch {
      return {
        indexVersion: 1,
        ownerUid: uid,
        updatedAtIso: new Date().toISOString(),
        latestBackupId: null,
        lastSuccessfulBackupMs: null,
        mediaBySha256: {},
        backups: [],
      };
    }
  }

  async writeBackupIndex(rootFolderId: string, index: BackupIndexV1): Promise<string> {
    const existingId = await this.findFileInParent(rootFolderId, INDEX_FILE_NAME);
    const bytes = new TextEncoder().encode(JSON.stringify(index, null, 2));
    const uploaded = await this.uploadResumable({
      parentId: rootFolderId,
      fileName: INDEX_FILE_NAME,
      mimeType: "application/json",
      bytes,
      existingFileId: existingId ?? undefined,
      appProperties: { caduxRole: "index" },
    });
    return uploaded.id;
  }

  private async probeResumableOffset(sessionUri: string, totalBytes: number): Promise<number> {
    const res = await fetch(sessionUri, {
      method: "PUT",
      headers: {
        "Content-Range": `bytes */${totalBytes}`,
      },
    });
    if (res.status === 200 || res.status === 201) {
      return totalBytes;
    }
    if (res.status === 308) {
      const rangeHeader = res.headers.get("Range") ?? res.headers.get("range") ?? "";
      const match = /bytes=0-(\d+)/.exec(rangeHeader);
      return match ? Number(match[1]) + 1 : 0;
    }
    if (res.status === 404 || res.status === 410) {
      return -1;
    }
    return 0;
  }

  async uploadResumable(options: {
    parentId: string;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
    existingFileId?: string;
    appProperties?: Record<string, string>;
    checkpoint?: BackupCheckpoint;
    onProgress?: (uploadedBytes: number, totalBytes: number, sessionUri?: string) => void;
  }): Promise<DriveUploadedFile> {
    const totalBytes = options.bytes.byteLength;
    let sessionUri = options.checkpoint?.sessionUri;
    let offset = 0;

    if (sessionUri && options.checkpoint?.targetFileName === options.fileName && totalBytes > 0) {
      const probedOffset = await this.probeResumableOffset(sessionUri, totalBytes).catch(() => -1);
      if (probedOffset >= 0 && probedOffset < totalBytes) {
        offset = probedOffset;
      } else {
        sessionUri = undefined;
      }
    } else {
      sessionUri = undefined;
    }

    if (!sessionUri) {
      const initHeaders = await this.authHeaders({
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": options.mimeType,
        "X-Upload-Content-Length": String(totalBytes),
      });
      const targetUrl = options.existingFileId
        ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(options.existingFileId)}?uploadType=resumable&fields=id,name,size`
        : `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,size`;
      const method = options.existingFileId ? "PATCH" : "POST";
      const metadata = options.existingFileId
        ? { name: options.fileName, ...(options.appProperties ? { appProperties: options.appProperties } : {}) }
        : {
            name: options.fileName,
            parents: [options.parentId],
            ...(options.appProperties ? { appProperties: options.appProperties } : {}),
          };
      const initRes = await fetchWithRetry(targetUrl, {
        method,
        headers: initHeaders,
        body: JSON.stringify(metadata),
      });
      if (!initRes.ok) {
        throw new Error(`Could not initiate Drive resumable upload for ${options.fileName} (${initRes.status}).`);
      }
      sessionUri = initRes.headers.get("Location") ?? initRes.headers.get("location") ?? undefined;
      if (!sessionUri) {
        throw new Error(`Google Drive did not return a resumable upload session URI for ${options.fileName}.`);
      }
      options.onProgress?.(0, totalBytes, sessionUri);
    }

    if (totalBytes === 0) {
      const emptyRes = await fetchWithRetry(sessionUri, {
        method: "PUT",
        headers: { "Content-Length": "0" },
      });
      if (!emptyRes.ok) {
        throw new Error(`Empty file upload failed (${emptyRes.status}).`);
      }
      const meta = (await emptyRes.json()) as { id: string; name?: string; size?: string };
      return { id: meta.id, name: meta.name ?? options.fileName, sizeBytes: Number(meta.size ?? 0) };
    }

    let finalMeta: { id: string; name?: string; size?: string } | null = null;
    while (offset < totalBytes) {
      const end = Math.min(offset + RESUMABLE_CHUNK_SIZE, totalBytes);
      const chunk = new Uint8Array(end - offset);
      chunk.set(options.bytes.subarray(offset, end));
      const chunkRes = await fetchWithRetry(sessionUri, {
        method: "PUT",
        headers: {
          "Content-Type": options.mimeType,
          "Content-Range": `bytes ${offset}-${end - 1}/${totalBytes}`,
        },
        body: chunk,
      });

      if (chunkRes.status === 200 || chunkRes.status === 201) {
        finalMeta = (await chunkRes.json()) as { id: string; name?: string; size?: string };
        offset = totalBytes;
        options.onProgress?.(totalBytes, totalBytes, sessionUri);
        break;
      }
      if (chunkRes.status === 308) {
        const rangeHeader = chunkRes.headers.get("Range") ?? chunkRes.headers.get("range") ?? "";
        const match = /bytes=0-(\d+)/.exec(rangeHeader);
        offset = match ? Number(match[1]) + 1 : end;
        options.onProgress?.(offset, totalBytes, sessionUri);
        continue;
      }
      throw new Error(`Drive upload chunk failed at byte ${offset} (${chunkRes.status}).`);
    }

    if (!finalMeta?.id) {
      throw new Error(`Drive upload completed without file metadata for ${options.fileName}.`);
    }
    return {
      id: finalMeta.id,
      name: finalMeta.name ?? options.fileName,
      sizeBytes: Number(finalMeta.size ?? totalBytes),
    };
  }

  async downloadFileBytes(fileId: string): Promise<Uint8Array> {
    const headers = await this.authHeaders();
    const res = await fetchWithRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers },
    );
    if (!res.ok) {
      throw new Error(`Could not download Drive file ${fileId} (${res.status}).`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async verifyFileExists(fileId: string): Promise<DriveFileMeta | null> {
    const headers = await this.authHeaders();
    const res = await fetchWithRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,name,trashed,size,mimeType`,
      { headers },
    );
    if (res.status === 404) return null;
    if (!res.ok) return null;
    const data = (await res.json()) as {
      id?: string;
      name?: string;
      trashed?: boolean;
      size?: string;
      mimeType?: string;
    };
    if (!data.id || data.trashed) return null;
    return {
      id: data.id,
      name: data.name ?? "",
      trashed: Boolean(data.trashed),
      sizeBytes: Number(data.size ?? 0),
      mimeType: data.mimeType ?? "application/octet-stream",
    };
  }

  async deleteFile(fileId: string): Promise<void> {
    const headers = await this.authHeaders();
    const res = await fetchWithRetry(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
      method: "DELETE",
      headers,
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Could not delete Drive backup file (${res.status}).`);
    }
  }
}

interface SandboxFileEntry {
  id: string;
  name: string;
  parentId: string | null;
  mimeType: string;
  trashed: boolean;
  dataB64?: string;
  sizeBytes: number;
}

interface SandboxDriveDb {
  seq: number;
  files: Record<string, SandboxFileEntry>;
}

const sandboxMemoryStore = new Map<string, SandboxDriveDb>();

function bytesToB64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export class EmulatorDriveSandboxTransport implements DriveTransport {
  readonly mode = "emulator-sandbox" as const;
  private readonly uid: string;
  private readonly email: string;

  constructor(uid: string, email = `${uid.slice(0, 10)}@drive-emulator.local`) {
    this.uid = uid;
    this.email = email;
  }

  private loadDb(): SandboxDriveDb {
    const mem = sandboxMemoryStore.get(this.uid);
    if (mem) return mem;
    if (typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(`${SANDBOX_STORAGE_PREFIX}${this.uid}`);
        if (raw) {
          const parsed = JSON.parse(raw) as SandboxDriveDb;
          sandboxMemoryStore.set(this.uid, parsed);
          return parsed;
        }
      } catch {
        // Ignore storage error.
      }
    }
    const empty: SandboxDriveDb = { seq: 1, files: {} };
    sandboxMemoryStore.set(this.uid, empty);
    return empty;
  }

  private saveDb(db: SandboxDriveDb): void {
    sandboxMemoryStore.set(this.uid, db);
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(`${SANDBOX_STORAGE_PREFIX}${this.uid}`, JSON.stringify(db));
      } catch {
        // Ignore quota limit in synthetic sandbox.
      }
    }
  }

  async getAboutInfo(): Promise<{ email: string | null; name: string | null; quota: DriveStorageQuota | null }> {
    const db = this.loadDb();
    const used = Object.values(db.files).reduce((sum, item) => sum + (item.trashed ? 0 : item.sizeBytes), 0);
    return {
      email: this.email,
      name: "Emulator Drive Sandbox",
      quota: {
        limitBytes: 15 * 1024 * 1024 * 1024,
        usageBytes: used,
        usageInDriveBytes: used,
      },
    };
  }

  private findOrCreateFolder(name: string, parentId: string | null): string {
    const db = this.loadDb();
    const existing = Object.values(db.files).find(
      (item) => !item.trashed && item.mimeType === FOLDER_MIME && item.name === name && item.parentId === parentId,
    );
    if (existing) return existing.id;
    const id = `sbx_folder_${db.seq++}`;
    db.files[id] = {
      id,
      name,
      parentId,
      mimeType: FOLDER_MIME,
      trashed: false,
      sizeBytes: 0,
    };
    this.saveDb(db);
    return id;
  }

  async ensureBackupFolderTree(dateFolderName: string): Promise<DriveFolderTree> {
    const rootFolderId = this.findOrCreateFolder(ROOT_FOLDER_NAME, null);
    const chatBackupsFolderId = this.findOrCreateFolder("Chat Backups", rootFolderId);
    const mediaFolderId = this.findOrCreateFolder("Media", rootFolderId);
    const dateFolderId = this.findOrCreateFolder(dateFolderName, chatBackupsFolderId);
    const imagesId = this.findOrCreateFolder("Images", mediaFolderId);
    const videosId = this.findOrCreateFolder("Videos", mediaFolderId);
    const attachmentsId = this.findOrCreateFolder("Attachments", mediaFolderId);
    return {
      rootFolderId,
      chatBackupsFolderId,
      dateFolderId,
      dateFolderName,
      mediaFolderId,
      mediaSubfolders: {
        Images: imagesId,
        Videos: videosId,
        Attachments: attachmentsId,
      },
    };
  }

  async readBackupIndex(rootFolderId: string, uid: string): Promise<BackupIndexV1> {
    const db = this.loadDb();
    const entry = Object.values(db.files).find(
      (item) => !item.trashed && item.parentId === rootFolderId && item.name === INDEX_FILE_NAME,
    );
    if (!entry?.dataB64) {
      return {
        indexVersion: 1,
        ownerUid: uid,
        updatedAtIso: new Date().toISOString(),
        latestBackupId: null,
        lastSuccessfulBackupMs: null,
        mediaBySha256: {},
        backups: [],
      };
    }
    return JSON.parse(new TextDecoder().decode(b64ToBytes(entry.dataB64))) as BackupIndexV1;
  }

  async writeBackupIndex(rootFolderId: string, index: BackupIndexV1): Promise<string> {
    const db = this.loadDb();
    const existing = Object.values(db.files).find(
      (item) => !item.trashed && item.parentId === rootFolderId && item.name === INDEX_FILE_NAME,
    );
    const bytes = new TextEncoder().encode(JSON.stringify(index, null, 2));
    const uploaded = await this.uploadResumable({
      parentId: rootFolderId,
      fileName: INDEX_FILE_NAME,
      mimeType: "application/json",
      bytes,
      existingFileId: existing?.id,
    });
    return uploaded.id;
  }

  async uploadResumable(options: {
    parentId: string;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
    existingFileId?: string;
    checkpoint?: BackupCheckpoint;
    onProgress?: (uploadedBytes: number, totalBytes: number, sessionUri?: string) => void;
  }): Promise<DriveUploadedFile> {
    const db = this.loadDb();
    const id = options.existingFileId ?? `sbx_file_${db.seq++}_${options.fileName.replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const total = options.bytes.byteLength;
    const fakeSession = options.checkpoint?.sessionUri || `sandbox-session://${id}`;
    options.onProgress?.(Math.floor(total / 2), total, fakeSession);
    db.files[id] = {
      id,
      name: options.fileName,
      parentId: options.parentId,
      mimeType: options.mimeType,
      trashed: false,
      dataB64: bytesToB64(options.bytes),
      sizeBytes: total,
    };
    this.saveDb(db);
    options.onProgress?.(total, total, fakeSession);
    return {
      id,
      name: options.fileName,
      sizeBytes: total,
      sha256: await sha256Hex(options.bytes),
    };
  }

  async downloadFileBytes(fileId: string): Promise<Uint8Array> {
    const db = this.loadDb();
    const item = db.files[fileId];
    if (!item || item.trashed || !item.dataB64) {
      throw new Error(`Sandbox Drive file ${fileId} not found.`);
    }
    return b64ToBytes(item.dataB64);
  }

  async verifyFileExists(fileId: string): Promise<DriveFileMeta | null> {
    const db = this.loadDb();
    const item = db.files[fileId];
    if (!item || item.trashed) return null;
    return {
      id: item.id,
      name: item.name,
      trashed: false,
      sizeBytes: item.sizeBytes,
      mimeType: item.mimeType,
    };
  }

  async deleteFile(fileId: string): Promise<void> {
    const db = this.loadDb();
    if (db.files[fileId]) {
      db.files[fileId].trashed = true;
      delete db.files[fileId].dataB64;
      this.saveDb(db);
    }
  }
}

export async function createDriveTransportForUser(uid: string): Promise<DriveTransport> {
  if (isDriveEmulatorSandboxMode()) {
    const token = await getValidDriveAccessToken(uid);
    if (!token) {
      throw new DriveAuthExpiredError("Connect the Emulator Drive Sandbox before starting a backup.");
    }
    return new EmulatorDriveSandboxTransport(uid);
  }
  return new GoogleDriveHttpTransport(async () => {
    const token = await getValidDriveAccessToken(uid);
    if (!token) {
      throw new DriveAuthExpiredError();
    }
    return token;
  });
}
