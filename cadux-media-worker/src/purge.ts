import { assertValidObjectKey, type B2StorageClient } from "./b2";
import {
  beginFirestoreTransaction,
  commitWrites,
  docResourceName,
  encodeFields,
  getFirestoreDocument,
  listSubcollectionDocs,
  makeQueueDocId,
  rollbackFirestoreTransaction,
} from "./firestore";
import { createPurgeJobToken } from "./validation";

export const MAX_PURGE_ATTEMPTS = 10;

export async function quarantineMalformedQueueRecord(params: {
  projectId: string;
  accessToken: string;
  sourceCollection: string;
  sourceDocId: string;
  reason: string;
  rawData: Record<string, unknown>;
  nowMs: number;
  fetchImpl: typeof fetch;
}): Promise<boolean> {
  const { projectId, accessToken, sourceCollection, sourceDocId, reason, rawData, nowMs, fetchImpl } = params;
  const deadDocName = docResourceName(projectId, `media_dead_letter/${sourceCollection}:${sourceDocId}`);
  const sourceDocName = docResourceName(projectId, `${sourceCollection}/${sourceDocId}`);
  const res = await commitWrites(
    projectId,
    accessToken,
    [
      {
        update: {
          name: deadDocName,
          fields: encodeFields({
            sourceCollection,
            sourceDocId,
            reason,
            rawData,
            quarantinedAt: new Date(nowMs),
          }),
        },
      },
      { delete: sourceDocName },
    ],
    undefined,
    fetchImpl,
  ).catch(() => ({ ok: false }));
  return res.ok;
}

/**
 * Transactionally claims a media item into `status: "purging"` with a unique `purgeJobToken`
 * and creates `media_purge_jobs/${queueDocId}` before any B2 deletion is permitted.
 * Guarantees Cron abandonment/expiry cannot race with `/api/media/upload/complete` or delete
 * an already-available upload.
 */
export async function claimMediaForPurge(params: {
  projectId: string;
  accessToken: string;
  conversationId: string;
  mediaId: string;
  mode: "abandon_timeout" | "expired" | "complete_validation_abort";
  nowMs: number;
  fetchImpl: typeof fetch;
}): Promise<{
  claimed: boolean;
  alreadyTerminal?: boolean;
  notEligibleYet?: boolean;
  objectKey?: string;
  uploadId?: string | null;
  purgeJobToken?: string;
}> {
  const { projectId, accessToken, conversationId, mediaId, mode, nowMs, fetchImpl } = params;
  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const internalPath = `media_internal_state/${queueDocId}`;
  const purgePath = `media_purge_jobs/${queueDocId}`;
  const timeoutPath = `media_upload_timeouts/${queueDocId}`;
  const expiryPath = `media_expiry_queue/${queueDocId}`;
  const finalStatus: "aborted" | "expired" = mode === "expired" ? "expired" : "aborted";

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(projectId, accessToken, fetchImpl);
    try {
      const [mediaDoc, internalDoc, purgeDoc, timeoutDoc, expiryDoc] = await Promise.all([
        getFirestoreDocument(projectId, accessToken, mediaPath, fetchImpl, txId),
        getFirestoreDocument(projectId, accessToken, internalPath, fetchImpl, txId),
        getFirestoreDocument(projectId, accessToken, purgePath, fetchImpl, txId),
        getFirestoreDocument(projectId, accessToken, timeoutPath, fetchImpl, txId),
        getFirestoreDocument(projectId, accessToken, expiryPath, fetchImpl, txId),
      ]);

      const queueCleanupWrites: Array<Record<string, unknown>> = [];
      if (
        (mode === "abandon_timeout" || mode === "complete_validation_abort")
        && timeoutDoc.exists
        && timeoutDoc.data.conversationId === conversationId
        && timeoutDoc.data.mediaId === mediaId
      ) {
        queueCleanupWrites.push({
          delete: timeoutDoc.name,
          ...(timeoutDoc.updateTime ? { currentDocument: { updateTime: timeoutDoc.updateTime } } : {}),
        });
      }
      if (
        mode === "expired"
        && expiryDoc.exists
        && expiryDoc.data.conversationId === conversationId
        && expiryDoc.data.mediaId === mediaId
      ) {
        queueCleanupWrites.push({
          delete: expiryDoc.name,
          ...(expiryDoc.updateTime ? { currentDocument: { updateTime: expiryDoc.updateTime } } : {}),
        });
      }

      if (!mediaDoc.exists) {
        if (queueCleanupWrites.length > 0) {
          const cleanRes = await commitWrites(projectId, accessToken, queueCleanupWrites, txId, fetchImpl);
          if (!cleanRes.ok) {
            await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
            continue;
          }
        } else {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        }
        return { claimed: false, alreadyTerminal: true };
      }

      const status = typeof mediaDoc.data.status === "string" ? mediaDoc.data.status : "";

      if (mode === "abandon_timeout" || mode === "complete_validation_abort") {
        if (status !== "uploading") {
          // Upload already completed ("available"), already claimed ("purging"), or terminal.
          // Clean up stale timeout doc for completed/terminal states, never touch B2!
          if (mode === "abandon_timeout" && status !== "purging" && queueCleanupWrites.length > 0) {
            const cleanRes = await commitWrites(projectId, accessToken, queueCleanupWrites, txId, fetchImpl);
            if (!cleanRes.ok) {
              await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
              continue;
            }
          } else {
            await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          }
          return { claimed: false, alreadyTerminal: status !== "uploading" };
        }

        if (mode === "abandon_timeout") {
          const abandonIso = typeof internalDoc.data.abandonAt === "string"
            ? internalDoc.data.abandonAt
            : typeof timeoutDoc.data.abandonAt === "string"
              ? timeoutDoc.data.abandonAt
              : "";
          const abandonMs = abandonIso ? Date.parse(abandonIso) : 0;
          if (!Number.isFinite(abandonMs) || abandonMs <= 0 || nowMs < abandonMs) {
            await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
            return { claimed: false, notEligibleYet: true };
          }
        }
      } else {
        // mode === "expired"
        if (status === "purged" || status === "expired" || status === "deleted_by_sender" || status === "aborted") {
          if (queueCleanupWrites.length > 0) {
            const cleanRes = await commitWrites(projectId, accessToken, queueCleanupWrites, txId, fetchImpl);
            if (!cleanRes.ok) {
              await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
              continue;
            }
          } else {
            await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          }
          return { claimed: false, alreadyTerminal: true };
        }
        if (status !== "uploading" && status !== "available") {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          return { claimed: false };
        }
        const expiresIso = typeof mediaDoc.data.expiresAt === "string"
          ? mediaDoc.data.expiresAt
          : typeof expiryDoc.data.expiresAt === "string"
            ? expiryDoc.data.expiresAt
            : "";
        const expiresMs = expiresIso ? Date.parse(expiresIso) : 0;
        if (!Number.isFinite(expiresMs) || expiresMs <= 0 || nowMs < expiresMs) {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          return { claimed: false, notEligibleYet: true };
        }
      }

      if (purgeDoc.exists) {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        return { claimed: false };
      }

      const objectKey = typeof internalDoc.data.b2ObjectKey === "string" && internalDoc.data.b2ObjectKey
        ? internalDoc.data.b2ObjectKey
        : typeof mediaDoc.data.b2ObjectKey === "string" && mediaDoc.data.b2ObjectKey
          ? mediaDoc.data.b2ObjectKey
          : mode === "expired" && typeof expiryDoc.data.b2ObjectKey === "string" && expiryDoc.data.b2ObjectKey
            ? expiryDoc.data.b2ObjectKey
            : typeof timeoutDoc.data.b2ObjectKey === "string" && timeoutDoc.data.b2ObjectKey
              ? timeoutDoc.data.b2ObjectKey
              : "";
      const uploadId = typeof internalDoc.data.b2UploadId === "string"
        ? internalDoc.data.b2UploadId
        : typeof mediaDoc.data.b2UploadId === "string"
          ? mediaDoc.data.b2UploadId
          : mode === "expired" && typeof expiryDoc.data.b2UploadId === "string"
            ? expiryDoc.data.b2UploadId
            : typeof timeoutDoc.data.b2UploadId === "string"
              ? timeoutDoc.data.b2UploadId
              : null;

      if (!objectKey) {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        return { claimed: false, alreadyTerminal: true };
      }

      const purgeJobToken = createPurgeJobToken();
      const writes: Array<Record<string, unknown>> = [
        {
          update: {
            name: mediaDoc.name,
            fields: encodeFields({
              status: "purging",
              purgeReason: finalStatus,
              purgeJobToken,
            }),
          },
          updateMask: { fieldPaths: ["status", "purgeReason", "purgeJobToken"] },
          ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
        },
        {
          update: {
            name: docResourceName(projectId, purgePath),
            fields: encodeFields({
              mediaId,
              conversationId,
              b2ObjectKey: objectKey,
              reason: finalStatus,
              uploadId,
              purgeJobToken,
              attempts: 0,
              nextRetryAt: new Date(nowMs),
              createdAt: new Date(nowMs),
              updatedAt: new Date(nowMs),
            }),
          },
          currentDocument: { exists: false },
        },
        ...queueCleanupWrites,
      ];

      if (internalDoc.exists) {
        writes.push({
          update: {
            name: internalDoc.name,
            fields: encodeFields({
              status: "purging",
              purgeJobToken,
            }),
          },
          updateMask: { fieldPaths: ["status", "purgeJobToken"] },
          ...(internalDoc.updateTime ? { currentDocument: { updateTime: internalDoc.updateTime } } : {}),
        });
      }

      const commitRes = await commitWrites(projectId, accessToken, writes, txId, fetchImpl);
      if (!commitRes.ok) {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        continue;
      }

      return {
        claimed: true,
        objectKey,
        uploadId,
        purgeJobToken,
      };
    } catch (err) {
      await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
      if (attempt === 4) throw err;
    }
  }

  return { claimed: false };
}

export async function executeB2PurgeJob(params: {
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  mediaId: string;
  conversationId: string;
  objectKey: string;
  finalStatus: "purged" | "expired" | "deleted_by_sender" | "aborted";
  uploadId?: string | null;
  purgeJobToken?: string | null;
  attempts: number;
  nowMs: number;
  fetchImpl: typeof fetch;
}): Promise<{ purged: boolean; quarantined?: boolean; error?: string }> {
  const {
    projectId, accessToken, b2, prefix, mediaId, conversationId,
    objectKey, finalStatus, uploadId, purgeJobToken, attempts, nowMs, fetchImpl,
  } = params;
  const safeKey = assertValidObjectKey(prefix, objectKey);
  const queueDocId = makeQueueDocId(conversationId, mediaId);

  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const internalPath = `media_internal_state/${queueDocId}`;
  const purgePath = `media_purge_jobs/${queueDocId}`;
  const expiryPath = `media_expiry_queue/${queueDocId}`;
  const timeoutPath = `media_upload_timeouts/${queueDocId}`;

  try {
    // Before touching B2, verify that mediaDoc is genuinely claimed in "purging" with our token
    // (prevents delayed/stale purge retries from deleting an active object).
    const preMedia = await getFirestoreDocument(projectId, accessToken, mediaPath, fetchImpl);
    if (preMedia.exists) {
      const preStatus = preMedia.data.status;
      if (preStatus === "available" || preStatus === "uploading") {
        throw new Error(`refused_purge_media_status_${String(preStatus)}`);
      }
      if (
        preStatus === "purging"
        && purgeJobToken
        && typeof preMedia.data.purgeJobToken === "string"
        && preMedia.data.purgeJobToken !== purgeJobToken
      ) {
        throw new Error("purge_job_token_mismatch");
      }
    }

    if (uploadId) {
      await b2.abortMultipartUpload({ objectKey: safeKey, uploadId }).catch(() => undefined);
    }
    await b2.deleteObjectAllVersions({ objectKey: safeKey });

    // Sweep EVERY deviceDeliveries record across all pages to clear wrappedKey values,
    // including standby __recovery__ targets and claimed recovery records, even when finalStatus === "purged".
    const deliveryDocs = await listSubcollectionDocs(
      projectId,
      accessToken,
      mediaPath,
      "deviceDeliveries",
      50,
      fetchImpl,
      100,
    );
    const deliveryUpdateWrites: Array<Record<string, unknown>> = [];
    for (const d of deliveryDocs) {
      const dStatus = typeof d.data.status === "string" ? d.data.status : "";
      const hasWrappedKey = d.data.wrappedKey !== null && d.data.wrappedKey !== undefined;
      const needsTerminalTransition = dStatus === "pending" || dStatus === "pending_key" || dStatus === "standby";

      if (needsTerminalTransition) {
        const nextStatus = finalStatus === "expired" ? "expired" : finalStatus;
        const reason = dStatus === "standby" ? `standby_cleared_${finalStatus}` : finalStatus;
        deliveryUpdateWrites.push({
          update: {
            name: d.name,
            fields: encodeFields({
              status: nextStatus,
              prunedReason: reason,
              wrappedKey: null,
              updatedAt: new Date(nowMs),
            }),
          },
          updateMask: { fieldPaths: ["status", "prunedReason", "wrappedKey", "updatedAt"] },
          ...(d.updateTime ? { currentDocument: { updateTime: d.updateTime } } : {}),
        });
      } else if (hasWrappedKey) {
        // Clear any leftover wrapped FEK on acked/claimed/stale_pruned while preserving status & audit history.
        deliveryUpdateWrites.push({
          update: {
            name: d.name,
            fields: encodeFields({
              wrappedKey: null,
              updatedAt: new Date(nowMs),
            }),
          },
          updateMask: { fieldPaths: ["wrappedKey", "updatedAt"] },
          ...(d.updateTime ? { currentDocument: { updateTime: d.updateTime } } : {}),
        });
      }
    }

    for (let i = 0; i < deliveryUpdateWrites.length; i += 400) {
      const chunkRes = await commitWrites(
        projectId,
        accessToken,
        deliveryUpdateWrites.slice(i, i + 400),
        undefined,
        fetchImpl,
      );
      if (!chunkRes.ok) {
        throw new Error(`firestore_delivery_finalize_conflict_${chunkRes.status}`);
      }
    }

    // Transactionally finalize mediaDoc + internalDoc + queue cleanup with strict token & updateTime preconditions.
    let finalized = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const txId = await beginFirestoreTransaction(projectId, accessToken, fetchImpl);
      try {
        const [mediaDoc, internalDoc, purgeDoc, expiryDoc, timeoutDoc] = await Promise.all([
          getFirestoreDocument(projectId, accessToken, mediaPath, fetchImpl, txId),
          getFirestoreDocument(projectId, accessToken, internalPath, fetchImpl, txId),
          getFirestoreDocument(projectId, accessToken, purgePath, fetchImpl, txId),
          getFirestoreDocument(projectId, accessToken, expiryPath, fetchImpl, txId),
          getFirestoreDocument(projectId, accessToken, timeoutPath, fetchImpl, txId),
        ]);

        const finalizeWrites: Array<Record<string, unknown>> = [];
        const docStatus = mediaDoc.exists ? String(mediaDoc.data.status ?? "") : "";

        if (mediaDoc.exists && docStatus === "purging") {
          const docToken = typeof mediaDoc.data.purgeJobToken === "string" ? mediaDoc.data.purgeJobToken : "";
          if (purgeJobToken && docToken && docToken !== purgeJobToken) {
            await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
            throw new Error("purge_job_token_mismatch");
          }
          finalizeWrites.push({
            update: {
              name: mediaDoc.name,
              fields: encodeFields({
                status: finalStatus,
                purgedAt: new Date(nowMs),
                purgeJobToken: null,
              }),
            },
            updateMask: { fieldPaths: ["status", "purgedAt", "purgeJobToken"] },
            ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
          });
        } else if (mediaDoc.exists && (docStatus === "available" || docStatus === "uploading")) {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          throw new Error(`refused_finalize_active_media_${docStatus}`);
        }

        if (internalDoc.exists) {
          const intStatus = String(internalDoc.data.status ?? "");
          if (intStatus === "purging" || !mediaDoc.exists || (docStatus !== "available" && docStatus !== "uploading")) {
            finalizeWrites.push({
              update: {
                name: internalDoc.name,
                fields: encodeFields({
                  status: docStatus === "purging" || !mediaDoc.exists ? finalStatus : docStatus,
                  b2ObjectKey: null,
                  b2UploadId: null,
                  b2VersionId: null,
                  b2ETag: null,
                  purgeJobToken: null,
                  purgedAt: new Date(nowMs),
                }),
              },
              updateMask: { fieldPaths: ["status", "b2ObjectKey", "b2UploadId", "b2VersionId", "b2ETag", "purgeJobToken", "purgedAt"] },
              ...(internalDoc.updateTime ? { currentDocument: { updateTime: internalDoc.updateTime } } : {}),
            });
          }
        }

        if (purgeDoc.exists) {
          const pToken = typeof purgeDoc.data.purgeJobToken === "string" ? purgeDoc.data.purgeJobToken : "";
          if (!purgeJobToken || !pToken || pToken === purgeJobToken) {
            finalizeWrites.push({
              delete: purgeDoc.name,
              ...(purgeDoc.updateTime ? { currentDocument: { updateTime: purgeDoc.updateTime } } : {}),
            });
          }
        }
        if (expiryDoc.exists && expiryDoc.data.conversationId === conversationId && expiryDoc.data.mediaId === mediaId) {
          finalizeWrites.push({
            delete: expiryDoc.name,
            ...(expiryDoc.updateTime ? { currentDocument: { updateTime: expiryDoc.updateTime } } : {}),
          });
        }
        if (timeoutDoc.exists && timeoutDoc.data.conversationId === conversationId && timeoutDoc.data.mediaId === mediaId) {
          finalizeWrites.push({
            delete: timeoutDoc.name,
            ...(timeoutDoc.updateTime ? { currentDocument: { updateTime: timeoutDoc.updateTime } } : {}),
          });
        }

        if (finalizeWrites.length === 0) {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          finalized = true;
          break;
        }

        const res = await commitWrites(projectId, accessToken, finalizeWrites, txId, fetchImpl);
        if (!res.ok) {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          continue;
        }
        finalized = true;
        break;
      } catch (innerErr) {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        throw innerErr;
      }
    }

    if (!finalized) {
      throw new Error("firestore_media_finalize_tx_conflict");
    }
    return { purged: true };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message.slice(0, 200) : "b2_purge_failed";
    const nextAttempts = attempts + 1;
    const purgeDocName = docResourceName(projectId, purgePath);

    if (nextAttempts >= MAX_PURGE_ATTEMPTS) {
      await commitWrites(
        projectId,
        accessToken,
        [
          {
            update: {
              name: docResourceName(projectId, `media_dead_letter/media_purge_jobs:${queueDocId}`),
              fields: encodeFields({
                sourceCollection: "media_purge_jobs",
                sourceDocId: queueDocId,
                mediaId,
                conversationId,
                b2ObjectKey: safeKey,
                reason: finalStatus,
                purgeJobToken: purgeJobToken ?? null,
                attempts: nextAttempts,
                lastError: errMsg,
                quarantinedAt: new Date(nowMs),
              }),
            },
          },
          { delete: purgeDocName },
        ],
        undefined,
        fetchImpl,
      ).catch(() => undefined);
      return { purged: false, quarantined: true, error: errMsg };
    }

    const backoffMs = Math.min(3_600_000, 30_000 * 2 ** Math.min(6, nextAttempts));
    await commitWrites(
      projectId,
      accessToken,
      [
        {
          update: {
            name: purgeDocName,
            fields: encodeFields({
              mediaId,
              conversationId,
              b2ObjectKey: safeKey,
              reason: finalStatus,
              uploadId: uploadId ?? null,
              purgeJobToken: purgeJobToken ?? null,
              attempts: nextAttempts,
              nextRetryAt: new Date(nowMs + backoffMs),
              lastError: errMsg,
              updatedAt: new Date(nowMs),
            }),
          },
        },
      ],
      undefined,
      fetchImpl,
    ).catch(() => undefined);
    return { purged: false, error: errMsg };
  }
}

export async function transitionDeliveryAndMaybePurge(params: {
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  conversationId: string;
  mediaId: string;
  targetKey: string;
  nextDeliveryStatus: "acked" | "stale_pruned";
  prunedReason: string | null;
  requireActorCheck?: { uid: string; deviceId?: string };
  nowMs: number;
  fetchImpl: typeof fetch;
}): Promise<{ transitioned: boolean; triggeredPurge: boolean; purged: boolean; conflict?: boolean; forbidden?: boolean }> {
  const {
    projectId, accessToken, b2, prefix, conversationId, mediaId,
    targetKey, nextDeliveryStatus, prunedReason, requireActorCheck, nowMs, fetchImpl,
  } = params;
  void b2;
  void prefix;

  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const deliveryPath = `${mediaPath}/deviceDeliveries/${targetKey}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(projectId, accessToken, fetchImpl);
    try {
      const [mediaDoc, deliveryDoc, convDoc, deviceDoc] = await Promise.all([
        getFirestoreDocument(projectId, accessToken, mediaPath, fetchImpl, txId),
        getFirestoreDocument(projectId, accessToken, deliveryPath, fetchImpl, txId),
        requireActorCheck
          ? getFirestoreDocument(projectId, accessToken, `conversations/${conversationId}`, fetchImpl, txId)
          : Promise.resolve(null),
        requireActorCheck?.deviceId
          ? getFirestoreDocument(projectId, accessToken, `users/${requireActorCheck.uid}/devices/${requireActorCheck.deviceId}`, fetchImpl, txId)
          : Promise.resolve(null),
      ]);

      if (requireActorCheck) {
        const members = Array.isArray(convDoc?.data.memberIds) ? (convDoc!.data.memberIds as unknown[]) : [];
        if (!convDoc?.exists || !members.includes(requireActorCheck.uid)) {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          return { transitioned: false, triggeredPurge: false, purged: false, forbidden: true };
        }
        if (requireActorCheck.deviceId && (!deviceDoc?.exists || deviceDoc.data.status !== "active")) {
          await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
          return { transitioned: false, triggeredPurge: false, purged: false, forbidden: true };
        }
      }

      if (!mediaDoc.exists || !deliveryDoc.exists) {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        return { transitioned: false, triggeredPurge: false, purged: false };
      }

      const dStatus = deliveryDoc.data.status;
      if ((dStatus !== "pending" && dStatus !== "pending_key") || mediaDoc.data.status !== "available") {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        return { transitioned: false, triggeredPurge: false, purged: false };
      }
      if (nextDeliveryStatus === "acked" && dStatus !== "pending") {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        return { transitioned: false, triggeredPurge: false, purged: false };
      }

      // Strict 7-day retention policy:
      // Delivery acknowledgements (/ack) and stale/unregister delivery transitions NEVER trigger
      // immediate B2 object deletion or shorten/reset expiresAt. Objects are purged only after
      // the 7-day server-authoritative expiry, sender deletion, upload abort, or account purge.
      const prevPending = Number(mediaDoc.data.pendingDeviceCount ?? 1);
      const nextPending = Math.max(0, prevPending - 1);
      const clearWrappedKey = nextDeliveryStatus === "stale_pruned";
      void queueDocId;

      const deliveryFields: Record<string, unknown> = {
        status: nextDeliveryStatus,
        ackedAt: nextDeliveryStatus === "acked" ? new Date(nowMs) : null,
        prunedReason,
        updatedAt: new Date(nowMs),
      };
      const deliveryFieldPaths = ["status", "ackedAt", "prunedReason", "updatedAt"];
      if (clearWrappedKey) {
        deliveryFields.wrappedKey = null;
        deliveryFieldPaths.push("wrappedKey");
      }

      const writes: Array<Record<string, unknown>> = [
        {
          update: {
            name: deliveryDoc.name,
            fields: encodeFields(deliveryFields),
          },
          updateMask: { fieldPaths: deliveryFieldPaths },
          ...(deliveryDoc.updateTime ? { currentDocument: { updateTime: deliveryDoc.updateTime } } : {}),
        },
        {
          update: {
            name: mediaDoc.name,
            fields: encodeFields({
              pendingDeviceCount: nextPending,
            }),
          },
          updateMask: { fieldPaths: ["pendingDeviceCount"] },
          ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
        },
      ];

      const commitRes = await commitWrites(projectId, accessToken, writes, txId, fetchImpl);
      if (!commitRes.ok) {
        await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, 20 * 2 ** attempt));
        }
        continue;
      }

      return { transitioned: true, triggeredPurge: false, purged: false };
    } catch (err) {
      await rollbackFirestoreTransaction(projectId, accessToken, txId, fetchImpl);
      if (attempt === 4) throw err;
    }
  }
  return { transitioned: false, triggeredPurge: false, purged: false, conflict: true };
}
