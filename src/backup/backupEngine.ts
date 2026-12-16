import type { ChatMessage, UserProfile } from "../domain/models";
import { isOfflineBrowser, recordConnectionDiagnostic } from "../firebase/connection";
import {
  fetchConversationMessagesHistory,
  getUserProfile,
  listUserConversationsSnapshot,
} from "../firebase/firestore";
import {
  getArchivedMessagesForConversation,
  loadBackupCheckpoint,
  loadLocalBackupStatus,
  mergeManifestIntoUserArchive,
  saveBackupCheckpoint,
  saveLocalBackupStatus,
  saveRestoredMediaDataUrl,
} from "./archiveStore";
import {
  bytesToBase64,
  decryptBytesFromBackup,
  encryptBytesForBackup,
  isEncryptedBackupEnvelope,
  sha256Hex,
  type EncryptedBackupEnvelope,
} from "./backupCrypto";
import { detectDeviceTimezone, formatBackupDateFolder } from "./backupScheduler";
import type {
  ArchiveSweepResult,
  BackedUpConversationRecord,
  BackedUpMessageRecord,
  BackupCheckpoint,
  BackupHistoryEntry,
  BackupIndexV1,
  BackupManifestV1,
  BackupProgressState,
  MediaBackupReference,
  MediaUploadCandidate,
  RestoreSummary,
} from "./backupTypes";
import {
  DriveAuthExpiredError,
  markDriveConnectionNeedsReauth,
  saveDriveQuotaSnapshot,
} from "./googleDriveAuth";
import { createDriveTransportForUser, type DriveTransport } from "./googleDriveClient";

export const ACTIVE_MESSAGE_WINDOW_LIMIT = 100;

interface SerializedUnencryptedManifestWrapper {
  format: "cadux-manifest-v1";
  encrypted: false;
  payloadSha256: string;
  manifest: BackupManifestV1;
}

function createBackupId(nowMs: number): string {
  const randomPart = Math.random().toString(36).slice(2, 8);
  return `bkp_${nowMs.toString(36)}_${randomPart}`;
}

function sanitizeBackupFileName(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 72) || "file";
}

function resolveMessageCreatedMs(message: ChatMessage): number {
  const ms = message.createdAt?.toMillis?.();
  return typeof ms === "number" && Number.isFinite(ms) ? ms : Date.now();
}

function resolveSenderMeta(
  senderId: string,
  profiles: Record<string, UserProfile | null>,
): { displayName: string; username?: string } {
  if (senderId === "deleted-account") return { displayName: "Deleted Account" };
  const profile = profiles[senderId];
  return {
    displayName: profile?.displayName?.trim() || (profile?.username ? `@${profile.username}` : "Cadux member"),
    ...(profile?.username ? { username: profile.username } : {}),
  };
}

export async function runChatBackup(options: {
  uid: string;
  passphrase?: string;
  incrementalOnly?: boolean;
  autoArchiveEnabled?: boolean;
  mediaAttachmentsByMessageId?: Record<string, MediaUploadCandidate[]>;
  retainActiveMessages?: number;
  onProgress?: (state: BackupProgressState) => void;
  transportOverride?: DriveTransport;
}): Promise<{
  entry: BackupHistoryEntry;
  manifest: BackupManifestV1;
  archiveResult: ArchiveSweepResult;
}> {
  const {
    uid,
    passphrase = "",
    incrementalOnly = false,
    autoArchiveEnabled = false,
    mediaAttachmentsByMessageId = {},
    retainActiveMessages = ACTIVE_MESSAGE_WINDOW_LIMIT,
    onProgress,
    transportOverride,
  } = options;

  if (!uid) {
    throw new Error("Sign in to Cadux before running a backup.");
  }
  if (!transportOverride && isOfflineBrowser()) {
    throw new Error("You are offline. Connect to the internet to back up to Google Drive.");
  }

  const nowMs = Date.now();
  const timeZone = detectDeviceTimezone();
  const dateFolder = formatBackupDateFolder(nowMs, timeZone);
  const existingCheckpoint = loadBackupCheckpoint(uid);
  const canReuseCheckpointId = existingCheckpoint
    && existingCheckpoint.incrementalOnly === incrementalOnly;
  const backupId = canReuseCheckpointId ? existingCheckpoint.backupId : createBackupId(nowMs);
  const useEncryption = passphrase.trim().length >= 8;

  const checkpoint: BackupCheckpoint = canReuseCheckpointId
    ? { ...existingCheckpoint }
    : {
        backupId,
        ownerUid: uid,
        startedAtMs: nowMs,
        dateFolder,
        incrementalOnly,
        completedMediaSha256: [],
      };
  saveBackupCheckpoint(uid, checkpoint);

  const localStatus = loadLocalBackupStatus(uid);
  saveLocalBackupStatus(uid, {
    ...localStatus,
    lastBackupStatus: "running",
    lastBackupError: "",
  });

  const report = (
    phase: BackupProgressState["phase"],
    percent: number,
    detail: string,
    processedItems = 0,
    totalItems = 0,
  ) => {
    onProgress?.({ phase, percent, detail, processedItems, totalItems });
  };

  try {
    report("scanning", 5, "Connecting to Google Drive and verifying folders…");
    const transport = transportOverride ?? await createDriveTransportForUser(uid);
    const about = await transport.getAboutInfo().catch(() => ({ email: null, name: null, quota: null }));
    if (about.quota) {
      saveDriveQuotaSnapshot(uid, about.quota, "");
    }

    const folderTree = await transport.ensureBackupFolderTree(dateFolder);
    const index: BackupIndexV1 = await transport.readBackupIndex(folderTree.rootFolderId, uid);

    report("scanning", 15, "Scanning conversations and older message pages…");
    const conversations = await listUserConversationsSnapshot(uid);
    const allMemberIds = new Set<string>();
    for (const conv of conversations) {
      conv.memberIds.forEach((id) => {
        if (id && id !== "deleted-account") allMemberIds.add(id);
      });
    }

    const profiles: Record<string, UserProfile | null> = {};
    await Promise.all(
      Array.from(allMemberIds).map(async (memberId) => {
        profiles[memberId] = await getUserProfile(memberId).catch(() => null);
      }),
    );

    const incrementalSinceMs = incrementalOnly
      ? (index.lastVerifiedMessageMs ?? index.lastSuccessfulBackupMs)
      : null;
    const rawConversationMessages = new Map<string, ChatMessage[]>();
    const backedUpConversations: BackedUpConversationRecord[] = [];
    const backedUpMessages: BackedUpMessageRecord[] = [];
    const deletedMessageIdsByConversation: Record<string, string[]> = {};
    const allUploadedMediaRefs: MediaBackupReference[] = [];
    const mediaUploadsPending: Array<{
      candidate: MediaUploadCandidate;
      sha256: string;
      messageId: string;
    }> = [];

    for (let i = 0; i < conversations.length; i += 1) {
      const conv = conversations[i];
      report(
        "scanning",
        15 + Math.round(((i + 1) / Math.max(1, conversations.length)) * 20),
        `Reading conversation ${i + 1} of ${conversations.length}…`,
        i + 1,
        conversations.length,
      );

      const permanentMessages = await fetchConversationMessagesHistory(conv.id);
      rawConversationMessages.set(conv.id, permanentMessages);

      // On full backup scans (within page limit), detect messages previously cached/archived
      // that were deleted in Firebase so restoration does not resurrect deleted messages.
      if (!incrementalOnly && permanentMessages.length < 2500) {
        const prevLocal = await getArchivedMessagesForConversation(uid, conv.id);
        const liveIdSet = new Set(permanentMessages.map((item) => item.id));
        const deletedIds = prevLocal.filter((item) => !liveIdSet.has(item.id)).map((item) => item.id);
        if (deletedIds.length > 0) {
          deletedMessageIdsByConversation[conv.id] = deletedIds;
        }
      }

      const convCursor = incrementalOnly
        ? (index.conversationCursors?.[conv.id]
          ?? (incrementalSinceMs !== null
            ? { lastMessageMs: incrementalSinceMs, boundaryIds: index.lastVerifiedBoundaryIds ?? [] }
            : null))
        : null;
      const boundarySet = convCursor ? new Set(convCursor.boundaryIds) : null;

      const peerProfiles: BackedUpConversationRecord["peerProfiles"] = {};
      for (const memberId of conv.memberIds) {
        const p = profiles[memberId];
        if (p) {
          peerProfiles[memberId] = {
            displayName: p.displayName,
            ...(p.username ? { username: p.username } : {}),
            ...(p.profileAvatar ? { profileAvatar: p.profileAvatar } : {}),
          };
        }
      }

      backedUpConversations.push({
        id: conv.id,
        kind: conv.kind,
        title: conv.title,
        memberIds: [...conv.memberIds],
        peerProfiles,
        createdAtMs: conv.createdAt?.toMillis?.() ?? null,
        updatedAtMs: conv.updatedAt?.toMillis?.() ?? null,
        lastMessageId: conv.lastMessageId ?? null,
        lastMessageText: conv.lastMessageText,
        lastMessageSenderId: conv.lastMessageSenderId,
        lastMessageAtMs: conv.lastMessageAt?.toMillis?.() ?? null,
        disappearingAfterSeconds: conv.disappearingAfterSeconds ?? 0,
      });

      for (const msg of permanentMessages) {
        const createdMs = resolveMessageCreatedMs(msg);
        if (convCursor) {
          if (createdMs < convCursor.lastMessageMs) {
            continue;
          }
          if (createdMs === convCursor.lastMessageMs && boundarySet?.has(msg.id)) {
            continue;
          }
        }
        const sender = resolveSenderMeta(msg.senderId, profiles);
        const messageHash = await sha256Hex(`${conv.id}|${msg.id}|${msg.senderId}|${createdMs}|${msg.text}`);
        const candidates = mediaAttachmentsByMessageId[msg.id] ?? [];
        const msgMediaRefs: MediaBackupReference[] = [];

        for (const candidate of candidates) {
          const mediaSha = await sha256Hex(candidate.bytes);
          const existingRef = index.mediaBySha256[mediaSha];
          let verifiedExisting = false;
          if (existingRef) {
            const meta = await transport.verifyFileExists(existingRef.driveFileId).catch(() => null);
            if (meta && !meta.trashed) {
              verifiedExisting = true;
              msgMediaRefs.push(existingRef);
              allUploadedMediaRefs.push(existingRef);
            }
          }
          if (!verifiedExisting && !mediaUploadsPending.some((pending) => pending.sha256 === mediaSha)) {
            mediaUploadsPending.push({ candidate, sha256: mediaSha, messageId: msg.id });
          }
        }

        const primaryCategory = mediaUploadsPending.find((item) => item.messageId === msg.id)?.candidate.category
          ?? msgMediaRefs[0]?.category;
        const messageType: BackedUpMessageRecord["messageType"] = primaryCategory === "Images"
          ? "image"
          : primaryCategory === "Videos"
            ? "video"
            : primaryCategory === "Attachments"
              ? "attachment"
              : "text";

        backedUpMessages.push({
          id: msg.id,
          conversationId: conv.id,
          senderId: msg.senderId,
          senderDisplayName: sender.displayName,
          ...(sender.username ? { senderUsername: sender.username } : {}),
          text: msg.text,
          kind: msg.kind ?? "user",
          messageType,
          createdAtMs: createdMs,
          neverExpires: msg.neverExpires,
          expiresAtMs: msg.expiresAt?.toMillis?.() ?? null,
          ...(msg.parentMessageId ? { parentMessageId: msg.parentMessageId } : {}),
          ...(msg.replyTo
            ? {
                replyTo: {
                  messageId: msg.replyTo.messageId,
                  senderId: msg.replyTo.senderId,
                  senderName: msg.replyTo.senderName ?? "Member",
                  textPreview: msg.replyTo.textPreview ?? "",
                },
              }
            : {}),
          ...(msgMediaRefs.length ? { mediaRefs: msgMediaRefs } : {}),
          sha256: messageHash,
        });
      }
    }

    // Upload deduplicated media separately under Media/{Images,Videos,Attachments}
    for (let m = 0; m < mediaUploadsPending.length; m += 1) {
      const pending = mediaUploadsPending[m];
      report(
        "uploading_media",
        38 + Math.round(((m + 1) / Math.max(1, mediaUploadsPending.length)) * 22),
        `Uploading media ${m + 1} of ${mediaUploadsPending.length}…`,
        m + 1,
        mediaUploadsPending.length,
      );
      const safeName = `${pending.sha256.slice(0, 16)}_${sanitizeBackupFileName(pending.candidate.fileName)}${useEncryption ? ".cdxenc" : ""}`;
      const uploadBytes = useEncryption
        ? new TextEncoder().encode(JSON.stringify(await encryptBytesForBackup(pending.candidate.bytes, passphrase)))
        : pending.candidate.bytes;
      const uploadedMedia = await transport.uploadResumable({
        parentId: folderTree.mediaSubfolders[pending.candidate.category],
        fileName: safeName,
        mimeType: useEncryption ? "application/json" : pending.candidate.mimeType,
        bytes: uploadBytes,
        appProperties: { caduxRole: "media", sha256: pending.sha256 },
      });
      const mediaRef: MediaBackupReference = {
        mediaId: pending.candidate.mediaId,
        sha256: pending.sha256,
        category: pending.candidate.category,
        mimeType: pending.candidate.mimeType,
        fileName: pending.candidate.fileName,
        sizeBytes: pending.candidate.bytes.byteLength,
        driveFileId: uploadedMedia.id,
        encrypted: useEncryption,
      };
      index.mediaBySha256[pending.sha256] = mediaRef;
      allUploadedMediaRefs.push(mediaRef);
      checkpoint.completedMediaSha256.push(pending.sha256);
      saveBackupCheckpoint(uid, checkpoint);

      for (const msg of backedUpMessages) {
        if (msg.id === pending.messageId) {
          msg.mediaRefs = [...(msg.mediaRefs ?? []), mediaRef];
        }
      }
    }

    // Canonical integrity checksum across backed-up conversation/message data.
    const canonicalPayload = JSON.stringify({
      conversations: backedUpConversations,
      messages: backedUpMessages,
      mediaRefs: allUploadedMediaRefs,
    });
    const payloadSha256 = await sha256Hex(canonicalPayload);

    if (checkpoint.payloadSha256 && checkpoint.payloadSha256 !== payloadSha256) {
      delete checkpoint.sessionUri;
    }
    checkpoint.payloadSha256 = payloadSha256;
    saveBackupCheckpoint(uid, checkpoint);

    const manifest: BackupManifestV1 = {
      backupVersion: 1,
      backupId,
      ownerUid: uid,
      createdAtIso: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
      dateFolder,
      timezone: timeZone,
      status: "in_progress",
      incrementalSinceMs,
      previousBackupId: index.latestBackupId,
      encrypted: useEncryption,
      conversations: backedUpConversations,
      messages: backedUpMessages,
      mediaRefs: allUploadedMediaRefs,
      ...(Object.keys(deletedMessageIdsByConversation).length > 0 ? { deletedMessageIdsByConversation } : {}),
      integrity: {
        conversationCount: backedUpConversations.length,
        messageCount: backedUpMessages.length,
        mediaCount: allUploadedMediaRefs.length,
        payloadSha256,
        verifiedAtIso: null,
      },
    };

    const targetFileName = `${backupId}${useEncryption ? ".cdxbak.json" : ".json"}`;
    const serializedEnvelope = useEncryption
      ? JSON.stringify(
          await encryptBytesForBackup(new TextEncoder().encode(JSON.stringify(manifest)), passphrase),
        )
      : JSON.stringify({
          format: "cadux-manifest-v1",
          encrypted: false,
          payloadSha256,
          manifest,
        } satisfies SerializedUnencryptedManifestWrapper);
    const manifestBytes = new TextEncoder().encode(serializedEnvelope);

    report("uploading_manifest", 65, "Uploading backup manifest to Google Drive…");
    checkpoint.targetFileName = targetFileName;
    checkpoint.totalBytes = manifestBytes.byteLength;
    saveBackupCheckpoint(uid, checkpoint);

    const uploadedManifest = await transport.uploadResumable({
      parentId: folderTree.dateFolderId,
      fileName: targetFileName,
      mimeType: "application/json",
      bytes: manifestBytes,
      checkpoint,
      appProperties: { caduxRole: "manifest", backupId, dateFolder },
      onProgress: (uploadedBytes, totalBytes, sessionUri) => {
        checkpoint.uploadedBytes = uploadedBytes;
        checkpoint.totalBytes = totalBytes;
        if (sessionUri) checkpoint.sessionUri = sessionUri;
        saveBackupCheckpoint(uid, checkpoint);
        const pct = 65 + Math.round((uploadedBytes / Math.max(1, totalBytes)) * 15);
        report("uploading_manifest", pct, `Uploading manifest (${Math.round((uploadedBytes / Math.max(1, totalBytes)) * 100)}%)…`);
      },
    });

    // Strict verification phase: re-download, decrypt/parse, and check every message & media ref BEFORE any archiving!
    report("verifying", 82, "Verifying uploaded backup integrity in Google Drive…");
    const verifiedBytes = await transport.downloadFileBytes(uploadedManifest.id);
    const verifiedManifest = await decodeAndVerifyManifestBytes(verifiedBytes, passphrase);
    if (verifiedManifest.backupId !== backupId || verifiedManifest.integrity.payloadSha256 !== payloadSha256) {
      throw new Error("Uploaded backup verification failed checksum validation.");
    }
    const verifiedMsgIds = new Set(verifiedManifest.messages.map((item) => item.id));
    for (const expected of backedUpMessages) {
      if (!verifiedMsgIds.has(expected.id)) {
        throw new Error(`Uploaded backup verification failed: missing message ${expected.id}.`);
      }
    }
    for (const ref of allUploadedMediaRefs) {
      const liveMeta = await transport.verifyFileExists(ref.driveFileId);
      if (!liveMeta || liveMeta.trashed) {
        throw new Error(`Uploaded backup verification failed: media file ${ref.fileName} is unavailable on Google Drive.`);
      }
    }

    const verifiedAtIso = new Date().toISOString();
    verifiedManifest.status = "verified";
    verifiedManifest.integrity.verifiedAtIso = verifiedAtIso;

    // Cache backed-up conversations/messages locally (and record detected deletions) without altering Firestore.
    await mergeManifestIntoUserArchive(
      uid,
      verifiedManifest.conversations,
      verifiedManifest.messages,
      null,
      verifiedManifest.deletedMessageIdsByConversation,
    );

    // Shared Firestore conversation archiving is intentionally disabled so backing up
    // never removes messages from another participant's Firestore history.
    let totalMessagesAcrossThreads = 0;
    for (const msgs of rawConversationMessages.values()) {
      totalMessagesAcrossThreads += msgs.length;
    }
    const archiveResult: ArchiveSweepResult = {
      archivedCount: 0,
      retainedActiveCount: totalMessagesAcrossThreads,
      skippedPeerOwnedCount: 0,
      errors: [],
    };
    void autoArchiveEnabled;
    void retainActiveMessages;

    const historyEntry: BackupHistoryEntry = {
      backupId,
      driveFileId: uploadedManifest.id,
      fileName: targetFileName,
      dateFolder,
      createdAtMs: nowMs,
      createdAtIso: verifiedManifest.createdAtIso,
      sizeBytes: uploadedManifest.sizeBytes,
      conversationCount: verifiedManifest.conversations.length,
      messageCount: verifiedManifest.messages.length,
      mediaCount: allUploadedMediaRefs.length,
      encrypted: useEncryption,
      verified: true,
      incremental: incrementalSinceMs !== null,
      previousBackupId: verifiedManifest.previousBackupId ?? index.latestBackupId ?? null,
      archivedOwnCount: 0,
      status: "verified",
    };

    let batchMaxMessageMs = index.lastVerifiedMessageMs ?? 0;
    const nextConversationCursors = { ...(index.conversationCursors ?? {}) };
    const globalBoundaryIds = new Set<string>(index.lastVerifiedBoundaryIds ?? []);

    for (const msg of verifiedManifest.messages) {
      if (msg.createdAtMs > batchMaxMessageMs) {
        batchMaxMessageMs = msg.createdAtMs;
        globalBoundaryIds.clear();
        globalBoundaryIds.add(msg.id);
      } else if (msg.createdAtMs === batchMaxMessageMs) {
        globalBoundaryIds.add(msg.id);
      }

      const prevCursor = nextConversationCursors[msg.conversationId];
      if (!prevCursor || msg.createdAtMs > prevCursor.lastMessageMs) {
        nextConversationCursors[msg.conversationId] = {
          lastMessageMs: msg.createdAtMs,
          boundaryIds: [msg.id],
        };
      } else if (msg.createdAtMs === prevCursor.lastMessageMs && !prevCursor.boundaryIds.includes(msg.id)) {
        nextConversationCursors[msg.conversationId] = {
          lastMessageMs: prevCursor.lastMessageMs,
          boundaryIds: [...prevCursor.boundaryIds, msg.id],
        };
      }
    }

    index.updatedAtIso = verifiedAtIso;
    index.latestBackupId = backupId;
    index.lastSuccessfulBackupMs = nowMs;
    index.lastVerifiedMessageMs = batchMaxMessageMs > 0 ? batchMaxMessageMs : (index.lastVerifiedMessageMs ?? nowMs);
    index.lastVerifiedBoundaryIds = Array.from(globalBoundaryIds).slice(-200);
    index.conversationCursors = nextConversationCursors;
    index.backups = [historyEntry, ...index.backups.filter((item) => item.backupId !== backupId)];
    await transport.writeBackupIndex(folderTree.rootFolderId, index);

    saveBackupCheckpoint(uid, null);
    saveLocalBackupStatus(uid, {
      lastSuccessfulBackupMs: nowMs,
      lastBackupStatus: "verified",
      lastBackupError: "",
      history: index.backups,
      hasEncryptionPassphraseConfigured: useEncryption || localStatus.hasEncryptionPassphraseConfigured,
    });

    recordConnectionDiagnostic({
      stage: "firestore-sync",
      status: "ok",
      attempt: 1,
      durationMs: Math.max(0, Date.now() - nowMs),
      code: "drive-backup-verified",
      message: `bkp=${backupId} msgs=${historyEntry.messageCount} archived=${archiveResult.archivedCount}`,
    });

    report("completed", 100, `Backup verified (${historyEntry.messageCount} messages saved).`);
    return { entry: historyEntry, manifest: verifiedManifest, archiveResult };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Google Drive backup failed.";
    if (error instanceof DriveAuthExpiredError) {
      markDriveConnectionNeedsReauth(uid, message);
    }
    const prev = loadLocalBackupStatus(uid);
    saveLocalBackupStatus(uid, {
      ...prev,
      lastBackupStatus: "failed",
      lastBackupError: message,
    });
    recordConnectionDiagnostic({
      stage: "firestore-sync",
      status: "error",
      attempt: 1,
      durationMs: Math.max(0, Date.now() - nowMs),
      code: error instanceof DriveAuthExpiredError ? "drive-auth-expired" : "drive-backup-failed",
      message: `bkp=${backupId}`,
    });
    report("failed", 0, message);
    throw error;
  }
}

export async function decodeAndVerifyManifestBytes(
  rawBytes: Uint8Array,
  passphrase: string,
): Promise<BackupManifestV1> {
  const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as unknown;
  if (isEncryptedBackupEnvelope(parsed)) {
    const plainBytes = await decryptBytesFromBackup(parsed as EncryptedBackupEnvelope, passphrase);
    const manifest = JSON.parse(new TextDecoder().decode(plainBytes)) as BackupManifestV1;
    if (manifest.backupVersion !== 1 || !Array.isArray(manifest.messages) || !Array.isArray(manifest.conversations)) {
      throw new Error("Decrypted Drive backup manifest structure is invalid.");
    }
    const canonicalPayload = JSON.stringify({
      conversations: manifest.conversations,
      messages: manifest.messages,
      mediaRefs: manifest.mediaRefs ?? [],
    });
    const actualSha = await sha256Hex(canonicalPayload);
    if (manifest.integrity?.payloadSha256 && actualSha !== manifest.integrity.payloadSha256) {
      throw new Error("Decrypted backup payload failed integrity hash verification.");
    }
    return manifest;
  }

  const wrapper = parsed as Partial<SerializedUnencryptedManifestWrapper>;
  if (wrapper?.format === "cadux-manifest-v1" && wrapper.manifest) {
    const manifest = wrapper.manifest;
    const canonicalPayload = JSON.stringify({
      conversations: manifest.conversations,
      messages: manifest.messages,
      mediaRefs: manifest.mediaRefs ?? [],
    });
    const actualSha = await sha256Hex(canonicalPayload);
    if (wrapper.payloadSha256 && actualSha !== wrapper.payloadSha256) {
      throw new Error("Backup manifest failed integrity hash verification.");
    }
    return manifest;
  }

  throw new Error("Unrecognized Cadux backup manifest format.");
}

export async function listDriveBackupsForUser(
  uid: string,
  transportOverride?: DriveTransport,
): Promise<BackupIndexV1 | null> {
  if (!uid) return null;
  const transport = transportOverride ?? await createDriveTransportForUser(uid);
  const tree = await transport.ensureBackupFolderTree(formatBackupDateFolder(Date.now()));
  const index = await transport.readBackupIndex(tree.rootFolderId, uid);
  const status = loadLocalBackupStatus(uid);
  saveLocalBackupStatus(uid, {
    ...status,
    lastSuccessfulBackupMs: index.lastSuccessfulBackupMs ?? status.lastSuccessfulBackupMs,
    history: index.backups,
  });
  return index;
}

export async function restoreChatBackup(options: {
  uid: string;
  backupId?: string;
  passphrase?: string;
  onProgress?: (state: BackupProgressState) => void;
  transportOverride?: DriveTransport;
}): Promise<RestoreSummary> {
  const { uid, backupId, passphrase = "", onProgress, transportOverride } = options;
  if (!uid) throw new Error("Sign in to Cadux before restoring a backup.");

  const transport = transportOverride ?? await createDriveTransportForUser(uid);
  const tree = await transport.ensureBackupFolderTree(formatBackupDateFolder(Date.now()));
  const index = await transport.readBackupIndex(tree.rootFolderId, uid);
  const targetId = backupId || index.latestBackupId || index.backups[0]?.backupId;
  const targetEntry = index.backups.find((item) => item.backupId === targetId);
  if (!targetEntry) {
    throw new Error("No verified Google Drive backup was found to restore.");
  }

  // Follow incremental backup links back to the base full snapshot
  // and fail explicitly if an intermediate snapshot was manually deleted.
  const chainDesc: BackupHistoryEntry[] = [];
  const visitedIds = new Set<string>();
  let cursorEntry: BackupHistoryEntry | undefined = targetEntry;
  while (cursorEntry && !visitedIds.has(cursorEntry.backupId)) {
    visitedIds.add(cursorEntry.backupId);
    chainDesc.push(cursorEntry);
    if (!cursorEntry.incremental || !cursorEntry.previousBackupId) {
      break;
    }
    const parentId: string = cursorEntry.previousBackupId;
    const parentEntry: BackupHistoryEntry | undefined = index.backups.find(
      (item) => item.backupId === parentId,
    );
    if (!parentEntry) {
      throw new Error(
        `Backup chain is incomplete: missing intermediate backup ${parentId}. Restore an earlier full backup or create a new full backup.`,
      );
    }
    cursorEntry = parentEntry;
  }
  const restoreChain = chainDesc.reverse();

  let totalLoaded = 0;
  let totalNew = 0;
  let totalDupes = 0;
  let mediaVerified = 0;
  const restoredConvIds = new Set<string>();
  const nowMs = Date.now();

  for (let step = 0; step < restoreChain.length; step += 1) {
    const stepEntry = restoreChain[step];
    onProgress?.({
      phase: "restoring",
      percent: 15 + Math.round(((step + 1) / restoreChain.length) * 75),
      detail: `Restoring backup ${step + 1} of ${restoreChain.length} (${stepEntry.dateFolder})…`,
      processedItems: step,
      totalItems: restoreChain.length,
    });

    const manifestBytes = await transport.downloadFileBytes(stepEntry.driveFileId);
    const manifest = await decodeAndVerifyManifestBytes(manifestBytes, passphrase);

    for (let i = 0; i < (manifest.mediaRefs?.length ?? 0); i += 1) {
      const ref = manifest.mediaRefs[i];
      const meta = await transport.verifyFileExists(ref.driveFileId);
      if (!meta || meta.trashed) continue;
      mediaVerified += 1;
      if (ref.sizeBytes <= 2 * 1024 * 1024) {
        const rawMediaBytes = await transport.downloadFileBytes(ref.driveFileId).catch(() => null);
        if (rawMediaBytes) {
          let plainBytes = rawMediaBytes;
          if (ref.encrypted) {
            const parsedEnv = JSON.parse(new TextDecoder().decode(rawMediaBytes)) as EncryptedBackupEnvelope;
            plainBytes = await decryptBytesFromBackup(parsedEnv, passphrase);
          }
          await saveRestoredMediaDataUrl(
            uid,
            ref.sha256,
            `data:${ref.mimeType};base64,${bytesToBase64(plainBytes)}`,
          );
        }
      }
    }

    const merged = await mergeManifestIntoUserArchive(
      uid,
      manifest.conversations,
      manifest.messages,
      nowMs,
      manifest.deletedMessageIdsByConversation,
    );
    manifest.conversations.forEach((conv) => restoredConvIds.add(conv.id));
    totalLoaded += merged.messagesLoaded;
    totalNew += merged.newMessagesAdded;
    totalDupes += merged.duplicatesSkipped;
  }

  onProgress?.({
    phase: "completed",
    percent: 100,
    detail: `Restored ${totalLoaded} messages (${totalNew} new, ${totalDupes} already synced).`,
    processedItems: totalLoaded,
    totalItems: totalLoaded,
  });

  return {
    backupId: targetEntry.backupId,
    conversationsRestored: restoredConvIds.size,
    messagesLoaded: totalLoaded,
    newMessagesAdded: totalNew,
    duplicatesSkipped: totalDupes,
    mediaVerified,
    restoredAtMs: nowMs,
  };
}

export async function deleteDriveBackupSnapshot(
  uid: string,
  backupId: string,
  transportOverride?: DriveTransport,
): Promise<BackupHistoryEntry[]> {
  if (!uid || !backupId) return [];
  const transport = transportOverride ?? await createDriveTransportForUser(uid);
  const tree = await transport.ensureBackupFolderTree(formatBackupDateFolder(Date.now()));
  const index = await transport.readBackupIndex(tree.rootFolderId, uid);
  const target = index.backups.find((item) => item.backupId === backupId);
  if (target?.driveFileId) {
    await transport.deleteFile(target.driveFileId);
  }
  const remaining = index.backups.filter((item) => item.backupId !== backupId);
  const nextIndex: BackupIndexV1 = {
    ...index,
    updatedAtIso: new Date().toISOString(),
    latestBackupId: remaining[0]?.backupId ?? null,
    lastSuccessfulBackupMs: remaining[0]?.createdAtMs ?? null,
    backups: remaining,
  };
  await transport.writeBackupIndex(tree.rootFolderId, nextIndex);
  const status = loadLocalBackupStatus(uid);
  saveLocalBackupStatus(uid, {
    ...status,
    lastSuccessfulBackupMs: nextIndex.lastSuccessfulBackupMs,
    history: remaining,
  });
  return remaining;
}
