import type {
  BackedUpConversationRecord,
  BackedUpMessageRecord,
  BackupCheckpoint,
  BackupHistoryEntry,
  BackupScheduleConfig,
} from "./backupTypes";
import { createDefaultBackupSchedule } from "./backupScheduler";

const SCHEDULE_PREFIX = "cadux:backup-schedule:v1:";
const CHECKPOINT_PREFIX = "cadux:backup-checkpoint:v1:";
const STATUS_PREFIX = "cadux:backup-status:v1:";
const ARCHIVE_PREFIX = "cadux:drive-archive:v1:";
const MEDIA_BLOB_PREFIX = "cadux:drive-media-cache:v1:";
const IDB_NAME = "cadux-drive-archive-v1";
const IDB_STORE = "archives";

export interface LocalBackupStatusSnapshot {
  lastSuccessfulBackupMs: number | null;
  lastBackupStatus: "idle" | "running" | "verified" | "failed";
  lastBackupError: string;
  history: BackupHistoryEntry[];
  hasEncryptionPassphraseConfigured: boolean;
}

export interface UserArchiveDataset {
  ownerUid: string;
  conversations: Record<string, BackedUpConversationRecord>;
  messagesByConversation: Record<string, Record<string, BackedUpMessageRecord>>;
  tombstonedMessageIds: Record<string, string[]>;
  lastRestoredAtMs: number | null;
}

const memoryArchives = new Map<string, UserArchiveDataset>();

function emptyArchive(uid: string): UserArchiveDataset {
  return {
    ownerUid: uid,
    conversations: {},
    messagesByConversation: {},
    tombstonedMessageIds: {},
    lastRestoredAtMs: null,
  };
}

function readJson<T>(key: string): T | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (value === null || value === undefined) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // Ignore restricted/quota storage failure cleanly.
  }
}

function openArchiveIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openArchiveIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key: string, value: unknown): Promise<boolean> {
  const db = await openArchiveIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.put(value, key);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
    } catch {
      resolve(false);
    }
  });
}

export function loadBackupScheduleConfig(uid: string): BackupScheduleConfig {
  const base = createDefaultBackupSchedule();
  if (!uid) return base;
  const saved = readJson<Partial<BackupScheduleConfig>>(`${SCHEDULE_PREFIX}${uid}`);
  if (!saved) return base;
  return {
    ...base,
    ...saved,
    hour: typeof saved.hour === "number" ? Math.max(0, Math.min(23, saved.hour)) : base.hour,
    minute: typeof saved.minute === "number" ? Math.max(0, Math.min(59, saved.minute)) : base.minute,
    weekday: typeof saved.weekday === "number" ? Math.max(0, Math.min(6, saved.weekday)) : base.weekday,
    dayOfMonth: typeof saved.dayOfMonth === "number" ? Math.max(1, Math.min(31, saved.dayOfMonth)) : base.dayOfMonth,
    month: typeof saved.month === "number" ? Math.max(1, Math.min(12, saved.month)) : base.month,
    timezone: typeof saved.timezone === "string" && saved.timezone.trim() ? saved.timezone : base.timezone,
  };
}

export function saveBackupScheduleConfig(uid: string, config: BackupScheduleConfig): void {
  if (!uid) return;
  writeJson(`${SCHEDULE_PREFIX}${uid}`, config);
}

export function loadBackupCheckpoint(uid: string): BackupCheckpoint | null {
  if (!uid) return null;
  return readJson<BackupCheckpoint>(`${CHECKPOINT_PREFIX}${uid}`);
}

export function saveBackupCheckpoint(uid: string, checkpoint: BackupCheckpoint | null): void {
  if (!uid) return;
  writeJson(`${CHECKPOINT_PREFIX}${uid}`, checkpoint);
}

export function loadLocalBackupStatus(uid: string): LocalBackupStatusSnapshot {
  const fallback: LocalBackupStatusSnapshot = {
    lastSuccessfulBackupMs: null,
    lastBackupStatus: "idle",
    lastBackupError: "",
    history: [],
    hasEncryptionPassphraseConfigured: false,
  };
  if (!uid) return fallback;
  const saved = readJson<Partial<LocalBackupStatusSnapshot>>(`${STATUS_PREFIX}${uid}`);
  if (!saved) return fallback;
  return {
    lastSuccessfulBackupMs: typeof saved.lastSuccessfulBackupMs === "number" ? saved.lastSuccessfulBackupMs : null,
    lastBackupStatus:
      saved.lastBackupStatus === "running"
      || saved.lastBackupStatus === "verified"
      || saved.lastBackupStatus === "failed"
        ? saved.lastBackupStatus
        : "idle",
    lastBackupError: typeof saved.lastBackupError === "string" ? saved.lastBackupError : "",
    history: Array.isArray(saved.history) ? saved.history : [],
    hasEncryptionPassphraseConfigured: saved.hasEncryptionPassphraseConfigured === true,
  };
}

export function saveLocalBackupStatus(uid: string, snapshot: LocalBackupStatusSnapshot): void {
  if (!uid) return;
  writeJson(`${STATUS_PREFIX}${uid}`, snapshot);
}

export async function loadUserArchiveDataset(uid: string): Promise<UserArchiveDataset> {
  if (!uid) return emptyArchive("");
  const fromIdb = await idbGet<UserArchiveDataset>(`${ARCHIVE_PREFIX}${uid}`);
  if (fromIdb && fromIdb.ownerUid === uid) {
    memoryArchives.set(uid, fromIdb);
    return fromIdb;
  }
  const fromLocal = readJson<UserArchiveDataset>(`${ARCHIVE_PREFIX}${uid}`);
  if (fromLocal && fromLocal.ownerUid === uid) {
    memoryArchives.set(uid, fromLocal);
    return fromLocal;
  }
  const mem = memoryArchives.get(uid);
  if (mem) return mem;
  const fresh = emptyArchive(uid);
  memoryArchives.set(uid, fresh);
  return fresh;
}

export async function saveUserArchiveDataset(uid: string, dataset: UserArchiveDataset): Promise<void> {
  if (!uid) return;
  memoryArchives.set(uid, dataset);
  const storedIdb = await idbSet(`${ARCHIVE_PREFIX}${uid}`, dataset);
  if (!storedIdb) {
    writeJson(`${ARCHIVE_PREFIX}${uid}`, dataset);
  } else {
    writeJson(`${ARCHIVE_PREFIX}${uid}`, dataset);
  }
}

export async function mergeManifestIntoUserArchive(
  uid: string,
  conversations: BackedUpConversationRecord[],
  messages: BackedUpMessageRecord[],
  restoredAtMs: number | null,
  deletedMessageIdsByConversation?: Record<string, string[]>,
): Promise<{
  conversationsMerged: number;
  messagesLoaded: number;
  newMessagesAdded: number;
  duplicatesSkipped: number;
}> {
  const dataset = await loadUserArchiveDataset(uid);
  if (!dataset.tombstonedMessageIds) {
    dataset.tombstonedMessageIds = {};
  }
  let conversationsMerged = 0;
  let newMessagesAdded = 0;
  let duplicatesSkipped = 0;

  for (const conv of conversations) {
    if (!conv.id) continue;
    const existingConv = dataset.conversations[conv.id];
    if (!existingConv || (conv.updatedAtMs ?? 0) >= (existingConv.updatedAtMs ?? 0)) {
      dataset.conversations[conv.id] = {
        ...existingConv,
        ...conv,
        peerProfiles: {
          ...(existingConv?.peerProfiles ?? {}),
          ...(conv.peerProfiles ?? {}),
        },
      };
    }
    conversationsMerged += 1;
    if (!dataset.messagesByConversation[conv.id]) {
      dataset.messagesByConversation[conv.id] = {};
    }
  }

  for (const msg of messages) {
    if (!msg.id || !msg.conversationId) continue;
    const tombstones = new Set(dataset.tombstonedMessageIds[msg.conversationId] ?? []);
    if (tombstones.has(msg.id)) {
      continue;
    }
    if (!dataset.messagesByConversation[msg.conversationId]) {
      dataset.messagesByConversation[msg.conversationId] = {};
    }
    const bucket = dataset.messagesByConversation[msg.conversationId];
    if (bucket[msg.id]) {
      duplicatesSkipped += 1;
      continue;
    }
    bucket[msg.id] = msg;
    newMessagesAdded += 1;
  }

  if (deletedMessageIdsByConversation) {
    for (const [convId, deletedIds] of Object.entries(deletedMessageIdsByConversation)) {
      if (!deletedIds.length) continue;
      const mergedTombstones = new Set([...(dataset.tombstonedMessageIds[convId] ?? []), ...deletedIds]);
      dataset.tombstonedMessageIds[convId] = Array.from(mergedTombstones);
      const bucket = dataset.messagesByConversation[convId];
      if (bucket) {
        for (const id of deletedIds) {
          delete bucket[id];
        }
      }
    }
  }

  if (restoredAtMs !== null) {
    dataset.lastRestoredAtMs = restoredAtMs;
  }

  await saveUserArchiveDataset(uid, dataset);
  return {
    conversationsMerged,
    messagesLoaded: messages.length,
    newMessagesAdded,
    duplicatesSkipped,
  };
}

export async function getArchivedMessagesForConversation(
  uid: string,
  conversationId: string,
): Promise<BackedUpMessageRecord[]> {
  if (!uid || !conversationId) return [];
  const dataset = await loadUserArchiveDataset(uid);
  const map = dataset.messagesByConversation[conversationId];
  if (!map) return [];
  const tombstones = new Set(dataset.tombstonedMessageIds?.[conversationId] ?? []);
  return Object.values(map)
    .filter((item) => !tombstones.has(item.id))
    .sort((left, right) => left.createdAtMs - right.createdAtMs || left.id.localeCompare(right.id));
}

export async function saveRestoredMediaDataUrl(
  uid: string,
  sha256: string,
  dataUrl: string,
): Promise<void> {
  if (!uid || !sha256 || !dataUrl) return;
  const key = `${MEDIA_BLOB_PREFIX}${uid}:${sha256}`;
  const storedIdb = await idbSet(key, dataUrl);
  if (!storedIdb) {
    writeJson(key, dataUrl);
  }
}

export async function loadRestoredMediaDataUrl(uid: string, sha256: string): Promise<string | null> {
  if (!uid || !sha256) return null;
  const key = `${MEDIA_BLOB_PREFIX}${uid}:${sha256}`;
  const fromIdb = await idbGet<string>(key);
  if (fromIdb) return fromIdb;
  return readJson<string>(key);
}
