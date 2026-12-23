import { getGoogleAccessToken, parseServiceAccountConfig } from "./auth";
import { createB2StorageClient } from "./b2";
import {
  commitWrites,
  docResourceName,
  encodeFields,
  getFirestoreDocument,
  listSubcollectionDocs,
  listSubcollectionDocsPage,
  runStructuredQuery,
} from "./firestore";
import {
  claimMediaForPurge,
  executeB2PurgeJob,
  quarantineMalformedQueueRecord,
  transitionDeliveryAndMaybePurge,
} from "./purge";
import type { Env, WorkerDependencies } from "./types";
import { AWAITING_KEY_SUFFIX, RECOVERY_TARGET_SUFFIX, isReservedDeviceId, resolveMediaLimits } from "./validation";

const QUERY_PAGE_SIZE = 25;
const PHASE4_PAGE_SIZE = 25;
const PHASE5_PAGE_SIZE = 25;

interface OrderedCursor {
  timeIso: string;
  docName: string;
}

interface CronCheckpoint {
  phase1Cursor: OrderedCursor | null;
  phase2Cursor: OrderedCursor | null;
  phase3Cursor: OrderedCursor | null;
  phase4PageToken: string | null;
  phase5PageToken: string | null;
}

function readCursor(data: Record<string, unknown>, prefix: string): OrderedCursor | null {
  const timeIso = typeof data[`${prefix}TimeIso`] === "string" ? (data[`${prefix}TimeIso`] as string) : "";
  const docName = typeof data[`${prefix}DocName`] === "string" ? (data[`${prefix}DocName`] as string) : "";
  return timeIso && docName ? { timeIso, docName } : null;
}

async function runOrderedDueQuery(params: {
  projectId: string;
  accessToken: string;
  collectionId: string;
  timeField: string;
  nowIso: string;
  limit: number;
  cursor: OrderedCursor | null;
  fetchImpl: typeof fetch;
}) {
  const structuredQuery: Record<string, unknown> = {
    from: [{ collectionId: params.collectionId }],
    where: {
      fieldFilter: {
        field: { fieldPath: params.timeField },
        op: "LESS_THAN_OR_EQUAL",
        value: { timestampValue: params.nowIso },
      },
    },
    orderBy: [
      { field: { fieldPath: params.timeField }, direction: "ASCENDING" },
      { field: { fieldPath: "__name__" }, direction: "ASCENDING" },
    ],
    limit: params.limit,
  };

  if (params.cursor) {
    structuredQuery.startAt = {
      values: [
        { timestampValue: params.cursor.timeIso },
        { referenceValue: params.cursor.docName },
      ],
      before: false, // Firestore REST before=false implements exclusive startAfter
    };
  }

  return runStructuredQuery(params.projectId, params.accessToken, structuredQuery, params.fetchImpl);
}

export async function handleScheduledMediaMaintenance(
  env: Env,
  deps?: WorkerDependencies,
): Promise<{
  purgeRetriesProcessed: number;
  abandonedUploadsProcessed: number;
  expiredProcessed: number;
  staleOrDeletedPruned: number;
  accountDeletionsProcessed: number;
  quarantinedCount: number;
  phaseErrors: string[];
}> {
  const rawFetchImpl = deps?.fetchImpl ?? fetch;
  const nowMs = deps?.nowMs?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
  if (!projectId) {
    return {
      purgeRetriesProcessed: 0,
      abandonedUploadsProcessed: 0,
      expiredProcessed: 0,
      staleOrDeletedPruned: 0,
      accountDeletionsProcessed: 0,
      quarantinedCount: 0,
      phaseErrors: [],
    };
  }

  const limits = resolveMediaLimits(env);
  const maxItemsPerPhase = limits.cronMaxItemsPerPhase;
  let subrequestCount = 0;
  const fetchImpl: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    subrequestCount += 1;
    return rawFetchImpl(input, init);
  }) as typeof fetch;
  const budgetReached = (): boolean =>
    limits.cronSubrequestBudget !== null && subrequestCount >= limits.cronSubrequestBudget;

  const creds = parseServiceAccountConfig(env);
  const accessToken = await getGoogleAccessToken(creds, { fetchImpl, nowMs });
  const b2 = deps?.b2Override ?? createB2StorageClient(env, () => {
    subrequestCount += 1;
  });

  const checkpointPath = "media_cron_checkpoints/maintenance";
  const checkpointDoc = await getFirestoreDocument(projectId, accessToken, checkpointPath, fetchImpl);
  const checkpoint: CronCheckpoint = {
    phase1Cursor: readCursor(checkpointDoc.data, "phase1Cursor"),
    phase2Cursor: readCursor(checkpointDoc.data, "phase2Cursor"),
    phase3Cursor: readCursor(checkpointDoc.data, "phase3Cursor"),
    phase4PageToken: typeof checkpointDoc.data.phase4PageToken === "string" ? checkpointDoc.data.phase4PageToken : null,
    phase5PageToken: typeof checkpointDoc.data.phase5PageToken === "string" ? checkpointDoc.data.phase5PageToken : null,
  };

  let purgeRetriesProcessed = 0;
  let abandonedUploadsProcessed = 0;
  let expiredProcessed = 0;
  let staleOrDeletedPruned = 0;
  let accountDeletionsProcessed = 0;
  let quarantinedCount = 0;
  const phaseErrors: string[] = [];

  // Phase 1: Cursor-paginated retry of pending B2 deletions in media_purge_jobs
  try {
    let cursor = checkpoint.phase1Cursor;
    let drained = false;
    while (purgeRetriesProcessed < maxItemsPerPhase && !budgetReached()) {
      const pageLimit = Math.min(QUERY_PAGE_SIZE, maxItemsPerPhase - purgeRetriesProcessed);
      const duePurges = await runOrderedDueQuery({
        projectId,
        accessToken,
        collectionId: "media_purge_jobs",
        timeField: "nextRetryAt",
        nowIso,
        limit: pageLimit,
        cursor,
        fetchImpl,
      });
      if (duePurges.length === 0) {
        drained = true;
        break;
      }

      for (const job of duePurges) {
        const retryIso = typeof job.data.nextRetryAt === "string" ? job.data.nextRetryAt : nowIso;
        cursor = { timeIso: retryIso, docName: job.name };

        const mediaId = typeof job.data.mediaId === "string" ? job.data.mediaId : "";
        const conversationId = typeof job.data.conversationId === "string" ? job.data.conversationId : "";
        const objectKey = typeof job.data.b2ObjectKey === "string" ? job.data.b2ObjectKey : "";
        const reason = job.data.reason === "expired" || job.data.reason === "deleted_by_sender" || job.data.reason === "aborted"
          ? job.data.reason
          : "purged";
        const uploadId = typeof job.data.uploadId === "string" ? job.data.uploadId : null;
        const purgeJobToken = typeof job.data.purgeJobToken === "string" ? job.data.purgeJobToken : null;
        const attempts = Number(job.data.attempts ?? 0);

        if (!mediaId || !conversationId || !objectKey) {
          const moved = await quarantineMalformedQueueRecord({
            projectId,
            accessToken,
            sourceCollection: "media_purge_jobs",
            sourceDocId: job.id,
            reason: "malformed_purge_job",
            rawData: job.data,
            nowMs,
            fetchImpl,
          });
          if (moved) quarantinedCount += 1;
          if (budgetReached()) break;
          continue;
        }

        const purgeRes = await executeB2PurgeJob({
          projectId,
          accessToken,
          b2,
          prefix: env.B2_PREFIX,
          mediaId,
          conversationId,
          objectKey,
          finalStatus: reason,
          uploadId,
          purgeJobToken,
          attempts,
          nowMs,
          fetchImpl,
        });
        if (purgeRes.quarantined) quarantinedCount += 1;
        purgeRetriesProcessed += 1;
        if (budgetReached()) break;
      }

      if (duePurges.length < pageLimit || budgetReached()) {
        drained = duePurges.length < pageLimit;
        break;
      }
    }
    checkpoint.phase1Cursor = drained ? null : cursor;
  } catch (err) {
    phaseErrors.push(`phase1:${err instanceof Error ? err.message : "unknown"}`);
  }

  // Phase 2: Transactional claim & cleanup of abandoned uploads (>24h in "uploading")
  try {
    let cursor = checkpoint.phase2Cursor;
    let drained = false;
    while (abandonedUploadsProcessed < maxItemsPerPhase && !budgetReached()) {
      const pageLimit = Math.min(QUERY_PAGE_SIZE, maxItemsPerPhase - abandonedUploadsProcessed);
      const dueTimeouts = await runOrderedDueQuery({
        projectId,
        accessToken,
        collectionId: "media_upload_timeouts",
        timeField: "abandonAt",
        nowIso,
        limit: pageLimit,
        cursor,
        fetchImpl,
      });
      if (dueTimeouts.length === 0) {
        drained = true;
        break;
      }

      for (const item of dueTimeouts) {
        const abandonIso = typeof item.data.abandonAt === "string" ? item.data.abandonAt : nowIso;
        cursor = { timeIso: abandonIso, docName: item.name };

        const mediaId = typeof item.data.mediaId === "string" ? item.data.mediaId : "";
        const conversationId = typeof item.data.conversationId === "string" ? item.data.conversationId : "";
        const objectKey = typeof item.data.b2ObjectKey === "string" ? item.data.b2ObjectKey : "";

        if (!mediaId || !conversationId || !objectKey) {
          const moved = await quarantineMalformedQueueRecord({
            projectId,
            accessToken,
            sourceCollection: "media_upload_timeouts",
            sourceDocId: item.id,
            reason: "malformed_upload_timeout",
            rawData: item.data,
            nowMs,
            fetchImpl,
          });
          if (moved) quarantinedCount += 1;
          if (budgetReached()) break;
          continue;
        }

        const claim = await claimMediaForPurge({
          projectId,
          accessToken,
          conversationId,
          mediaId,
          mode: "abandon_timeout",
          nowMs,
          fetchImpl,
        });
        if (!claim.claimed || !claim.objectKey || !claim.purgeJobToken) {
          abandonedUploadsProcessed += 1;
          if (budgetReached()) break;
          continue;
        }

        await executeB2PurgeJob({
          projectId,
          accessToken,
          b2,
          prefix: env.B2_PREFIX,
          mediaId,
          conversationId,
          objectKey: claim.objectKey,
          finalStatus: "aborted",
          uploadId: claim.uploadId,
          purgeJobToken: claim.purgeJobToken,
          attempts: 0,
          nowMs,
          fetchImpl,
        });
        abandonedUploadsProcessed += 1;
        if (budgetReached()) break;
      }

      if (dueTimeouts.length < pageLimit || budgetReached()) {
        drained = dueTimeouts.length < pageLimit;
        break;
      }
    }
    checkpoint.phase2Cursor = drained ? null : cursor;
  } catch (err) {
    phaseErrors.push(`phase2:${err instanceof Error ? err.message : "unknown"}`);
  }

  // Phase 3: Transactional claim & sweep of expired media (>7 days)
  try {
    let cursor = checkpoint.phase3Cursor;
    let drained = false;
    while (expiredProcessed < maxItemsPerPhase && !budgetReached()) {
      const pageLimit = Math.min(QUERY_PAGE_SIZE, maxItemsPerPhase - expiredProcessed);
      const dueExpired = await runOrderedDueQuery({
        projectId,
        accessToken,
        collectionId: "media_expiry_queue",
        timeField: "expiresAt",
        nowIso,
        limit: pageLimit,
        cursor,
        fetchImpl,
      });
      if (dueExpired.length === 0) {
        drained = true;
        break;
      }

      for (const item of dueExpired) {
        const expIso = typeof item.data.expiresAt === "string" ? item.data.expiresAt : nowIso;
        cursor = { timeIso: expIso, docName: item.name };

        const mediaId = typeof item.data.mediaId === "string" ? item.data.mediaId : "";
        const conversationId = typeof item.data.conversationId === "string" ? item.data.conversationId : "";
        const objectKey = typeof item.data.b2ObjectKey === "string" ? item.data.b2ObjectKey : "";

        if (!mediaId || !conversationId || !objectKey) {
          const moved = await quarantineMalformedQueueRecord({
            projectId,
            accessToken,
            sourceCollection: "media_expiry_queue",
            sourceDocId: item.id,
            reason: "malformed_expiry_item",
            rawData: item.data,
            nowMs,
            fetchImpl,
          });
          if (moved) quarantinedCount += 1;
          if (budgetReached()) break;
          continue;
        }

        const claim = await claimMediaForPurge({
          projectId,
          accessToken,
          conversationId,
          mediaId,
          mode: "expired",
          nowMs,
          fetchImpl,
        });
        if (!claim.claimed || !claim.objectKey || !claim.purgeJobToken) {
          expiredProcessed += 1;
          if (budgetReached()) break;
          continue;
        }

        await executeB2PurgeJob({
          projectId,
          accessToken,
          b2,
          prefix: env.B2_PREFIX,
          mediaId,
          conversationId,
          objectKey: claim.objectKey,
          finalStatus: "expired",
          uploadId: claim.uploadId,
          purgeJobToken: claim.purgeJobToken,
          attempts: 0,
          nowMs,
          fetchImpl,
        });
        expiredProcessed += 1;
        if (budgetReached()) break;
      }

      if (dueExpired.length < pageLimit || budgetReached()) {
        drained = dueExpired.length < pageLimit;
        break;
      }
    }
    checkpoint.phase3Cursor = drained ? null : cursor;
  } catch (err) {
    phaseErrors.push(`phase3:${err instanceof Error ? err.message : "unknown"}`);
  }

  // Phase 4: Bounded single-page sweep of active expiry queue for stale (>30d) & deleted accounts
  const staleCutoffMs = nowMs - limits.deviceStaleSeconds * 1000;
  const deletionCache = new Map<string, boolean>();
  const deviceCache = new Map<string, { exists: boolean; status: string; lastActiveMs: number }>();

  const isDeletedUser = async (uid: string): Promise<boolean> => {
    if (deletionCache.has(uid)) return deletionCache.get(uid) === true;
    const job = await getFirestoreDocument(projectId, accessToken, `account_deletion_jobs/${uid}`, fetchImpl);
    const deleted = job.exists;
    deletionCache.set(uid, deleted);
    return deleted;
  };

  const getDeviceState = async (uid: string, deviceId: string) => {
    const cacheKey = `${uid}:${deviceId}`;
    if (deviceCache.has(cacheKey)) return deviceCache.get(cacheKey)!;
    const doc = await getFirestoreDocument(projectId, accessToken, `users/${uid}/devices/${deviceId}`, fetchImpl);
    const iso = typeof doc.data.lastActiveAt === "string" ? doc.data.lastActiveAt : "";
    const state = {
      exists: doc.exists,
      status: typeof doc.data.status === "string" ? doc.data.status : "",
      lastActiveMs: iso ? Date.parse(iso) : 0,
    };
    deviceCache.set(cacheKey, state);
    return state;
  };

  try {
    if (!budgetReached()) {
      const pageLimit4 = Math.min(PHASE4_PAGE_SIZE, maxItemsPerPhase);
      const activePage = await listSubcollectionDocsPage(
        projectId,
        accessToken,
        "",
        "media_expiry_queue",
        pageLimit4,
        checkpoint.phase4PageToken ?? undefined,
        fetchImpl,
      );

      let abortedPhase4 = false;
      for (const queueItem of activePage.docs) {
        if (budgetReached()) {
          abortedPhase4 = true;
          break;
        }
        const mediaId = typeof queueItem.data.mediaId === "string" ? queueItem.data.mediaId : "";
        const conversationId = typeof queueItem.data.conversationId === "string" ? queueItem.data.conversationId : "";
        if (!conversationId || !mediaId) continue;

        const mediaDoc = await getFirestoreDocument(
          projectId,
          accessToken,
          `conversations/${conversationId}/mediaMessages/${mediaId}`,
          fetchImpl,
        );
        if (!mediaDoc.exists || mediaDoc.data.status !== "available") {
          if (budgetReached()) {
            abortedPhase4 = true;
            break;
          }
          continue;
        }

        const senderId = typeof mediaDoc.data.senderId === "string" ? mediaDoc.data.senderId : "";
        if (senderId && senderId !== "deleted-account" && !budgetReached() && await isDeletedUser(senderId)) {
          await commitWrites(
            projectId,
            accessToken,
            [
              {
                update: {
                  name: mediaDoc.name,
                  fields: encodeFields({ senderId: "deleted-account" }),
                },
                updateMask: { fieldPaths: ["senderId"] },
                ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
              },
            ],
            undefined,
            fetchImpl,
          );
        }
        if (budgetReached()) {
          abortedPhase4 = true;
          break;
        }

        const deliveries = await listSubcollectionDocs(
          projectId,
          accessToken,
          `conversations/${conversationId}/mediaMessages/${mediaId}`,
          "deviceDeliveries",
          50,
          fetchImpl,
        );
        for (const del of deliveries) {
          if (budgetReached()) {
            abortedPhase4 = true;
            break;
          }
          if (del.data.status !== "pending" && del.data.status !== "pending_key") continue;
          const uid = typeof del.data.uid === "string" ? del.data.uid : "";
          const deviceId = typeof del.data.deviceId === "string" ? del.data.deviceId : "";
          if (!uid || !deviceId) continue;

          let pruneReason: string | null = null;
          if (await isDeletedUser(uid)) {
            pruneReason = "account_deleted";
          } else if (deviceId !== RECOVERY_TARGET_SUFFIX && deviceId !== AWAITING_KEY_SUFFIX) {
            if (isReservedDeviceId(deviceId)) {
              pruneReason = "invalid_reserved_device";
            } else {
              const dev = await getDeviceState(uid, deviceId);
              if (!dev.exists || dev.status !== "active" || dev.lastActiveMs < staleCutoffMs) {
                pruneReason = dev.status === "signed_out" || dev.status === "revoked"
                  ? `device_${dev.status}`
                  : "device_stale_30d";
              }
            }
          }

          if (pruneReason && !budgetReached()) {
            const res = await transitionDeliveryAndMaybePurge({
              projectId,
              accessToken,
              b2,
              prefix: env.B2_PREFIX,
              conversationId,
              mediaId,
              targetKey: del.id,
              nextDeliveryStatus: "stale_pruned",
              prunedReason: pruneReason,
              nowMs,
              fetchImpl,
            });
            if (res.transitioned) staleOrDeletedPruned += 1;
          }
        }
        if (abortedPhase4 || budgetReached()) {
          abortedPhase4 = true;
          break;
        }
      }
      if (!abortedPhase4) {
        checkpoint.phase4PageToken = activePage.nextPageToken ?? null;
      }
    }
  } catch (err) {
    phaseErrors.push(`phase4:${err instanceof Error ? err.message : "unknown"}`);
  }

  // Phase 5: Bounded sweep of account_deletion_jobs to scrub orphaned device/recovery keys
  try {
    if (!budgetReached()) {
      const pageLimit5 = Math.min(PHASE5_PAGE_SIZE, maxItemsPerPhase);
      const deletionPage = await listSubcollectionDocsPage(
        projectId,
        accessToken,
        "",
        "account_deletion_jobs",
        pageLimit5,
        checkpoint.phase5PageToken ?? undefined,
        fetchImpl,
      );

      let abortedPhase5 = false;
      for (const delJob of deletionPage.docs) {
        if (budgetReached()) {
          abortedPhase5 = true;
          break;
        }
        const uid = delJob.id;
        if (!uid) continue;
        const devices = await listSubcollectionDocs(projectId, accessToken, `users/${uid}`, "devices", 50, fetchImpl);
        const writes: Array<Record<string, unknown>> = [];

        for (const dev of devices) {
          if (dev.data.status !== "revoked") {
            writes.push({
              update: {
                name: dev.name,
                fields: encodeFields({
                  status: "revoked",
                  fcmTokenHash: null,
                  updatedAt: new Date(nowMs),
                }),
              },
              updateMask: { fieldPaths: ["status", "fcmTokenHash", "updatedAt"] },
            });
          }
          const handle = typeof dev.data.targetHandle === "string" ? dev.data.targetHandle : "";
          if (handle) {
            writes.push({ delete: docResourceName(projectId, `media_target_handles/${handle}`) });
          }
        }

        writes.push({ delete: docResourceName(projectId, `users/${uid}/mediaRecovery/current`) });

        for (let i = 0; i < writes.length; i += 400) {
          await commitWrites(projectId, accessToken, writes.slice(i, i + 400), undefined, fetchImpl);
        }
        accountDeletionsProcessed += 1;
        if (budgetReached()) {
          abortedPhase5 = true;
          break;
        }
      }

      if (!abortedPhase5) {
        checkpoint.phase5PageToken = deletionPage.nextPageToken ?? null;
      }
    }
  } catch (err) {
    phaseErrors.push(`phase5:${err instanceof Error ? err.message : "unknown"}`);
  }

  // Persist cursor checkpoint for next cron invocation
  await commitWrites(
    projectId,
    accessToken,
    [
      {
        update: {
          name: docResourceName(projectId, checkpointPath),
          fields: encodeFields({
            phase1CursorTimeIso: checkpoint.phase1Cursor?.timeIso ?? null,
            phase1CursorDocName: checkpoint.phase1Cursor?.docName ?? null,
            phase2CursorTimeIso: checkpoint.phase2Cursor?.timeIso ?? null,
            phase2CursorDocName: checkpoint.phase2Cursor?.docName ?? null,
            phase3CursorTimeIso: checkpoint.phase3Cursor?.timeIso ?? null,
            phase3CursorDocName: checkpoint.phase3Cursor?.docName ?? null,
            phase4PageToken: checkpoint.phase4PageToken,
            phase5PageToken: checkpoint.phase5PageToken,
            updatedAt: new Date(nowMs),
          }),
        },
      },
    ],
    undefined,
    rawFetchImpl,
  ).catch((err) => {
    phaseErrors.push(`checkpoint:${err instanceof Error ? err.message : "unknown"}`);
  });

  return {
    purgeRetriesProcessed,
    abandonedUploadsProcessed,
    expiredProcessed,
    staleOrDeletedPruned,
    accountDeletionsProcessed,
    quarantinedCount,
    phaseErrors,
  };
}
