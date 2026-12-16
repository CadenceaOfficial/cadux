export type BackupFrequency = "daily" | "weekly" | "monthly" | "yearly";

export type MediaBackupCategory = "Images" | "Videos" | "Attachments";

export interface BackupScheduleConfig {
  enabled: boolean;
  frequency: BackupFrequency;
  hour: number;
  minute: number;
  /** 0 = Sunday .. 6 = Saturday (used for weekly backups) */
  weekday: number;
  /** 1..31 (clamped to actual month length, used for monthly & yearly backups) */
  dayOfMonth: number;
  /** 1..12 (used for yearly backups) */
  month: number;
  timezone: string;
  autoArchiveEnabled: boolean;
}

export interface DriveConnectionState {
  connected: boolean;
  needsReauth: boolean;
  accountEmail: string | null;
  accountName: string | null;
  mode: "google-oauth" | "emulator-sandbox" | "unconfigured";
  storageQuota: DriveStorageQuota | null;
  lastError: string;
}

export interface DriveStorageQuota {
  limitBytes: number | null;
  usageBytes: number | null;
  usageInDriveBytes: number | null;
}

export interface MediaBackupReference {
  mediaId: string;
  sha256: string;
  category: MediaBackupCategory;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  driveFileId: string;
  encrypted: boolean;
}

export interface BackedUpReplyMetadata {
  messageId: string;
  senderId: string;
  senderName: string;
  textPreview: string;
}

export interface BackedUpMessageRecord {
  id: string;
  conversationId: string;
  senderId: string;
  senderDisplayName: string;
  senderUsername?: string;
  text: string;
  kind: "user" | "system";
  messageType: "text" | "image" | "video" | "attachment";
  createdAtMs: number;
  neverExpires: boolean;
  expiresAtMs: number | null;
  parentMessageId?: string;
  replyTo?: BackedUpReplyMetadata;
  mediaRefs?: MediaBackupReference[];
  sha256: string;
}

export interface BackedUpConversationRecord {
  id: string;
  kind: "direct" | "group";
  title: string;
  memberIds: string[];
  peerProfiles: Record<string, { displayName: string; username?: string; profileAvatar?: string }>;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  lastMessageId: string | null;
  lastMessageText: string;
  lastMessageSenderId: string;
  lastMessageAtMs: number | null;
  disappearingAfterSeconds: number;
}

export interface BackupManifestV1 {
  backupVersion: 1;
  backupId: string;
  ownerUid: string;
  createdAtIso: string;
  createdAtMs: number;
  dateFolder: string;
  timezone: string;
  status: "in_progress" | "verified" | "failed";
  incrementalSinceMs: number | null;
  previousBackupId: string | null;
  encrypted: boolean;
  conversations: BackedUpConversationRecord[];
  messages: BackedUpMessageRecord[];
  mediaRefs: MediaBackupReference[];
  deletedMessageIdsByConversation?: Record<string, string[]>;
  integrity: {
    conversationCount: number;
    messageCount: number;
    mediaCount: number;
    payloadSha256: string;
    verifiedAtIso: string | null;
  };
}

export interface BackupHistoryEntry {
  backupId: string;
  driveFileId: string;
  fileName: string;
  dateFolder: string;
  createdAtMs: number;
  createdAtIso: string;
  sizeBytes: number;
  conversationCount: number;
  messageCount: number;
  mediaCount: number;
  encrypted: boolean;
  verified: boolean;
  incremental?: boolean;
  previousBackupId?: string | null;
  archivedOwnCount: number;
  status: "verified" | "failed";
  errorMessage?: string;
}

export interface ConversationBackupCursor {
  lastMessageMs: number;
  boundaryIds: string[];
}

export interface BackupIndexV1 {
  indexVersion: 1;
  ownerUid: string;
  updatedAtIso: string;
  latestBackupId: string | null;
  lastSuccessfulBackupMs: number | null;
  lastVerifiedMessageMs?: number | null;
  lastVerifiedBoundaryIds?: string[];
  conversationCursors?: Record<string, ConversationBackupCursor>;
  mediaBySha256: Record<string, MediaBackupReference>;
  backups: BackupHistoryEntry[];
}

export interface BackupProgressState {
  phase:
    | "idle"
    | "scanning"
    | "uploading_media"
    | "uploading_manifest"
    | "verifying"
    | "archiving"
    | "restoring"
    | "completed"
    | "failed";
  percent: number;
  detail: string;
  processedItems: number;
  totalItems: number;
}

export interface BackupCheckpoint {
  backupId: string;
  ownerUid: string;
  startedAtMs: number;
  dateFolder: string;
  incrementalOnly?: boolean;
  payloadSha256?: string;
  sessionUri?: string;
  targetFileName?: string;
  uploadedBytes?: number;
  totalBytes?: number;
  completedMediaSha256: string[];
}

export interface RestoreSummary {
  backupId: string;
  conversationsRestored: number;
  messagesLoaded: number;
  newMessagesAdded: number;
  duplicatesSkipped: number;
  mediaVerified: number;
  restoredAtMs: number;
}

export interface ArchiveSweepResult {
  archivedCount: number;
  retainedActiveCount: number;
  skippedPeerOwnedCount: number;
  errors: string[];
}

export interface MediaUploadCandidate {
  mediaId: string;
  category: MediaBackupCategory;
  mimeType: string;
  fileName: string;
  bytes: Uint8Array;
}
