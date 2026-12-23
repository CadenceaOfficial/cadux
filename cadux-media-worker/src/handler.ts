import {
  computeSpkiSha256Hex,
  getGoogleAccessToken,
  parseServiceAccountConfig,
  validateEcdhP256Spki,
  verifyDeviceKeySignature,
  verifyFirebaseAccountActive,
  verifyFirebaseIdToken,
  verifyPeerDeviceCertificate,
} from "./auth";
import {
  assertValidObjectKey,
  buildMediaObjectKey,
  createB2StorageClient,
  normalizeETag,
  type B2StorageClient,
} from "./b2";
import { handleScheduledMediaMaintenance } from "./cron";
import {
  beginFirestoreTransaction,
  commitWrites,
  dispatchMediaAvailableFcm,
  docResourceName,
  encodeFields,
  getConversationMembers,
  getFirestoreDocument,
  listConversationTargetKeys,
  listSubcollectionDocs,
  listSubcollectionDocsPage,
  makeQueueDocId,
  rollbackFirestoreTransaction,
  runStructuredQuery,
  verifyUserEligible,
} from "./firestore";
import { claimMediaForPurge, executeB2PurgeJob, transitionDeliveryAndMaybePurge } from "./purge";
import { checkRateLimit } from "./rateLimit";
import type { Env, MediaCategory, MediaLimits, PeerDeviceCertificate, PlainMediaMetadata, WorkerDependencies } from "./types";
import {
  ALLOWED_CATEGORIES,
  AWAITING_KEY_SUFFIX,
  HEX_SHA_PATTERN,
  MAX_JSON_BODY_BYTES,
  MAX_UPLOAD_OVERHEAD_BYTES,
  RECOVERY_TARGET_SUFFIX,
  SAFE_HANDLE_PATTERN,
  SAFE_ID_PATTERN,
  SAFE_UID_PATTERN,
  createChallengeId,
  createMediaId,
  createPurgeJobToken,
  createTargetHandle,
  expectedPartSizeBytes,
  isAllowedMimeType,
  isOriginAllowed,
  isReservedDeviceId,
  isTransportModeEnvelope,
  makeRecoveryHandle,
  makeTargetKey,
  parseAllowedOrigins,
  resolveMediaLimits,
  validateEncryptedMetadata,
  validateEncryptionEnvelope,
  validateOptionalNumericMeta,
  validatePlainMediaMetadata,
  validateWrappedKeyEntry,
} from "./validation";

export { handleScheduledMediaMaintenance };

const CHALLENGE_TTL_MS = 120_000;
const CHALLENGE_ACTIONS = new Set(["device_register", "device_rotate_identity", "recovery_register"]);

function resolveCorsHeaders(
  request: Request,
  allowedOrigins: Set<string>,
  allowLocalhostOrigins: boolean,
): Record<string, string> {
  const origin = request.headers.get("Origin")?.trim() ?? "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
  if (origin && isOriginAllowed(origin, allowedOrigins, allowLocalhostOrigins)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: extraHeaders ? { ...corsHeaders, ...extraHeaders } : corsHeaders,
  });
}

function extractBearerToken(request: Request): string {
  const auth = request.headers.get("Authorization")?.trim() ?? "";
  return auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
}

async function readBoundedJson(request: Request): Promise<Record<string, unknown>> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const len = Number(contentLengthHeader);
    if (Number.isFinite(len) && len > MAX_JSON_BODY_BYTES) throw new Error("payload_too_large");
  }
  if (!request.body) throw new Error("empty_body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_JSON_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error("payload_too_large");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const parsed = JSON.parse(new TextDecoder().decode(combined)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_json_object");
  }
  return parsed as Record<string, unknown>;
}

function enforceEndpointRateLimit(
  uid: string,
  pathname: string,
  nowMs: number,
  corsHeaders: Record<string, string>,
): Response | null {
  const rules: Record<string, { limit: number; windowMs: number }> = {
    "/api/devices/challenge": { limit: 20, windowMs: 60_000 },
    "/api/devices/register": { limit: 10, windowMs: 60_000 },
    "/api/devices/recovery-key": { limit: 10, windowMs: 60_000 },
    "/api/media/upload/init": { limit: 30, windowMs: 60_000 },
    "/api/media/upload/part-url": { limit: 200, windowMs: 60_000 },
  };
  const rule = rules[pathname];
  if (!rule) return null;
  const result = checkRateLimit({
    key: `${pathname}:${uid}`,
    limit: rule.limit,
    windowMs: rule.windowMs,
    nowMs,
  });
  if (!result.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded. Please retry later.", code: "rate_limited" },
      429,
      corsHeaders,
      { "Retry-After": String(result.retryAfterSeconds) },
    );
  }
  return null;
}

export async function handleMediaWorkerRequest(
  request: Request,
  env: Env,
  deps?: WorkerDependencies,
): Promise<Response> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const nowMs = deps?.nowMs?.() ?? Date.now();
  const url = new URL(request.url);
  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const allowLocalhost = env.ALLOW_LOCALHOST_ORIGINS === "true";
  const corsHeaders = resolveCorsHeaders(request, allowedOrigins, allowLocalhost);

  const origin = request.headers.get("Origin")?.trim() ?? "";
  if (origin && !isOriginAllowed(origin, allowedOrigins, allowLocalhost)) {
    return jsonResponse({ error: "Origin not permitted." }, 403, corsHeaders);
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // Minimize unauthenticated /health exposure: do not leak bucket, region, limits, or secret state.
  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({ status: "ok", service: "cadux-media-worker" }, 200, corsHeaders);
  }

  const bearerToken = extractBearerToken(request);
  if (!bearerToken) {
    return jsonResponse({ error: "Authentication required." }, 401, corsHeaders);
  }

  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
  if (!projectId) {
    return jsonResponse({ error: "Worker Firebase project configuration is incomplete." }, 503, corsHeaders);
  }

  let verifiedUser;
  try {
    verifiedUser = await verifyFirebaseIdToken(bearerToken, projectId, {
      fetchImpl,
      jwksOverride: deps?.jwksOverride,
      nowMs,
    });
  } catch {
    return jsonResponse({ error: "Invalid or expired Firebase ID token." }, 401, corsHeaders);
  }

  let accessToken: string;
  let b2: B2StorageClient;
  try {
    const creds = parseServiceAccountConfig(env);
    accessToken = await getGoogleAccessToken(creds, { fetchImpl, nowMs });
    b2 = deps?.b2Override ?? createB2StorageClient(env);
  } catch {
    return jsonResponse({ error: "Media backend credentials are not configured." }, 503, corsHeaders);
  }

  if (env.ENFORCE_AUTH_REVOCATION_CHECK !== "false") {
    const accountCheck = await verifyFirebaseAccountActive({
      projectId,
      accessToken,
      uid: verifiedUser.uid,
      authTimeSec: verifiedUser.authTimeSec,
      fetchImpl,
      nowMs,
    });
    if (!accountCheck.ok) {
      return jsonResponse(
        { error: "Session revoked or account disabled.", code: accountCheck.reason ?? "session_revoked" },
        401,
        corsHeaders,
      );
    }
  }

  const limits = resolveMediaLimits(env);

  if (request.method === "GET" && url.pathname === "/api/media/upload/status") {
    return handleUploadStatus({ url, uid: verifiedUser.uid, projectId, accessToken, b2, nowMs, fetchImpl, corsHeaders });
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405, corsHeaders);
  }

  const rateLimited = enforceEndpointRateLimit(verifiedUser.uid, url.pathname, nowMs, corsHeaders);
  if (rateLimited) return rateLimited;

  let body: Record<string, unknown>;
  try {
    body = await readBoundedJson(request);
  } catch (err) {
    const code = err instanceof Error && err.message === "payload_too_large" ? 413 : 400;
    return jsonResponse({ error: "Invalid request payload." }, code, corsHeaders);
  }

  switch (url.pathname) {
    case "/api/devices/challenge":
      return handleDeviceChallenge({ body, uid: verifiedUser.uid, projectId, accessToken, nowMs, fetchImpl, corsHeaders });
    case "/api/devices/register":
      return handleRegisterDevice({ body, uid: verifiedUser.uid, projectId, accessToken, nowMs, fetchImpl, corsHeaders });
    case "/api/devices/recovery-key":
      return handleRegisterRecoveryKey({ body, uid: verifiedUser.uid, projectId, accessToken, nowMs, fetchImpl, corsHeaders });
    case "/api/devices/heartbeat":
      return handleDeviceHeartbeat({ body, uid: verifiedUser.uid, projectId, accessToken, nowMs, fetchImpl, corsHeaders });
    case "/api/devices/unregister":
      return handleUnregisterDevice({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, nowMs, fetchImpl, corsHeaders });
    case "/api/media/targets":
      return handleListMediaTargets({ body, uid: verifiedUser.uid, projectId, accessToken, limits, nowMs, fetchImpl, corsHeaders });
    case "/api/media/pending-grants":
      return handleListPendingGrants({ body, uid: verifiedUser.uid, projectId, accessToken, limits, nowMs, fetchImpl, corsHeaders });
    case "/api/media/upload/init":
      return handleUploadInit({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, limits, nowMs, fetchImpl, corsHeaders });
    case "/api/media/upload/part-url":
      return handleUploadPartUrl({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, limits, nowMs, fetchImpl, corsHeaders });
    case "/api/media/upload/complete":
      return handleUploadComplete({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, limits, nowMs, fetchImpl, corsHeaders });
    case "/api/media/upload/abort":
      return handleUploadAbort({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, nowMs, fetchImpl, corsHeaders });
    case "/api/media/claim-device":
      return handleClaimDeviceDelivery({ body, uid: verifiedUser.uid, projectId, accessToken, nowMs, fetchImpl, corsHeaders });
    case "/api/media/grant-device-key":
      return handleGrantDeviceKey({ body, uid: verifiedUser.uid, projectId, accessToken, nowMs, fetchImpl, corsHeaders });
    case "/api/media/download/url":
      return handleDownloadUrl({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, limits, nowMs, fetchImpl, corsHeaders });
    case "/api/media/ack":
      return handleDeliveryAck({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, nowMs, fetchImpl, corsHeaders });
    case "/api/media/delete":
      return handleSenderDelete({ body, uid: verifiedUser.uid, projectId, accessToken, b2, prefix: env.B2_PREFIX, nowMs, fetchImpl, corsHeaders });
    default:
      return jsonResponse({ error: "Not found." }, 404, corsHeaders);
  }
}

async function handleDeviceChallenge(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const action = typeof ctx.body.action === "string" ? ctx.body.action.trim() : "";
  const rawDeviceId = typeof ctx.body.deviceId === "string" ? ctx.body.deviceId.trim() : "";
  if (!CHALLENGE_ACTIONS.has(action)) {
    return jsonResponse({ error: "Invalid challenge action." }, 400, ctx.corsHeaders);
  }
  if (action === "device_register" || action === "device_rotate_identity") {
    if (!rawDeviceId || !SAFE_ID_PATTERN.test(rawDeviceId) || isReservedDeviceId(rawDeviceId)) {
      return jsonResponse({ error: "Valid non-reserved deviceId is required for device registration challenge." }, 400, ctx.corsHeaders);
    }
  } else if (rawDeviceId && (!SAFE_ID_PATTERN.test(rawDeviceId) || isReservedDeviceId(rawDeviceId))) {
    return jsonResponse({ error: "Invalid or reserved deviceId." }, 400, ctx.corsHeaders);
  }

  const [eligible, existingDeviceDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    rawDeviceId
      ? getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${rawDeviceId}`, ctx.fetchImpl)
      : Promise.resolve(null),
  ]);
  if (!eligible) {
    return jsonResponse({ error: "Account is not eligible." }, 403, ctx.corsHeaders);
  }

  let targetHandle: string | null = null;
  if (action === "device_register" || action === "device_rotate_identity") {
    const existingHandle = existingDeviceDoc?.exists && typeof existingDeviceDoc.data.targetHandle === "string"
      ? existingDeviceDoc.data.targetHandle
      : "";
    targetHandle = existingHandle || createTargetHandle();
  } else if (action === "recovery_register") {
    targetHandle = makeRecoveryHandle(ctx.uid);
  }

  const challenge = createChallengeId();
  const expiresAt = new Date(ctx.nowMs + CHALLENGE_TTL_MS);
  const res = await commitWrites(
    ctx.projectId,
    ctx.accessToken,
    [
      {
        update: {
          name: docResourceName(ctx.projectId, `users/${ctx.uid}/mediaChallenges/${challenge}`),
          fields: encodeFields({
            uid: ctx.uid,
            action,
            deviceId: rawDeviceId || null,
            pendingTargetHandle: targetHandle,
            used: false,
            createdAt: new Date(ctx.nowMs),
            expiresAt,
          }),
        },
        currentDocument: { exists: false },
      },
    ],
    undefined,
    ctx.fetchImpl,
  );
  if (!res.ok) {
    return jsonResponse({ error: "Failed to allocate challenge; please retry." }, 409, ctx.corsHeaders);
  }
  return jsonResponse({
    ok: true,
    challenge,
    ...(targetHandle ? { targetHandle } : {}),
    expiresAtIso: expiresAt.toISOString(),
  }, 200, ctx.corsHeaders);
}

function parsePeerDeviceCertificate(raw: unknown): PeerDeviceCertificate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    obj.version !== "cadux-device-cert-v1"
    || typeof obj.uid !== "string"
    || typeof obj.targetHandle !== "string"
    || typeof obj.identityKeyFingerprint !== "string"
    || typeof obj.publicKeySpkiB64 !== "string"
    || typeof obj.keyVersion !== "number"
    || !Number.isInteger(obj.keyVersion)
    || obj.keyVersion < 1
    || typeof obj.signatureB64 !== "string"
  ) {
    return null;
  }
  return {
    version: "cadux-device-cert-v1",
    uid: obj.uid.trim(),
    targetHandle: obj.targetHandle.trim(),
    identityKeyFingerprint: obj.identityKeyFingerprint.trim().toLowerCase(),
    publicKeySpkiB64: obj.publicKeySpkiB64.trim(),
    keyVersion: obj.keyVersion,
    signatureB64: obj.signatureB64.trim(),
  };
}

async function handleRegisterDevice(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const deviceId = typeof ctx.body.deviceId === "string" ? ctx.body.deviceId.trim() : "";
  const platform = ctx.body.platform === "android" ? "android" : ctx.body.platform === "web" ? "web" : "";
  const publicKeySpkiB64 = typeof ctx.body.publicKeySpkiB64 === "string" ? ctx.body.publicKeySpkiB64.trim() : "";
  const identityKeySpkiB64 = typeof ctx.body.identityKeySpkiB64 === "string" ? ctx.body.identityKeySpkiB64.trim() : "";
  const keySignatureB64 = typeof ctx.body.keySignatureB64 === "string" ? ctx.body.keySignatureB64.trim() : "";
  const previousIdentitySignatureB64 = typeof ctx.body.previousIdentitySignatureB64 === "string"
    ? ctx.body.previousIdentitySignatureB64.trim()
    : "";
  const peerCertificate = parsePeerDeviceCertificate(ctx.body.peerCertificate);
  const challenge = typeof ctx.body.challenge === "string" ? ctx.body.challenge.trim() : "";
  const deviceLabel = typeof ctx.body.deviceLabel === "string" ? ctx.body.deviceLabel.trim().slice(0, 64) : platform;
  const keyVersion = typeof ctx.body.keyVersion === "number" && Number.isInteger(ctx.body.keyVersion) && ctx.body.keyVersion >= 1
    ? ctx.body.keyVersion
    : -1;
  const fcmTokenHash = typeof ctx.body.fcmTokenHash === "string" && HEX_SHA_PATTERN.test(ctx.body.fcmTokenHash.trim())
    ? ctx.body.fcmTokenHash.trim().toLowerCase()
    : null;

  if (
    !SAFE_ID_PATTERN.test(deviceId)
    || isReservedDeviceId(deviceId)
    || !platform
    || !publicKeySpkiB64
    || !identityKeySpkiB64
    || !keySignatureB64
    || !peerCertificate
    || !SAFE_ID_PATTERN.test(challenge)
    || keyVersion < 1
  ) {
    return jsonResponse({ error: "Invalid device registration payload or missing peerCertificate." }, 400, ctx.corsHeaders);
  }

  try {
    await validateEcdhP256Spki(publicKeySpkiB64);
  } catch {
    return jsonResponse({ error: "Invalid ECDH P-256 public key." }, 400, ctx.corsHeaders);
  }

  // Verify the submitted signature binds action, uid, deviceId, keyVersion, publicKey, identityKey, and challenge.
  const sigValid = await verifyDeviceKeySignature({
    identityKeySpkiB64,
    keySignatureB64,
    canonicalPayload: `cadux-device-key-v2:${ctx.uid}:${deviceId}:${keyVersion}:${publicKeySpkiB64}:${identityKeySpkiB64}:${challenge}`,
  });
  if (!sigValid) {
    return jsonResponse({ error: "Device identity key signature verification failed." }, 400, ctx.corsHeaders);
  }

  if (
    peerCertificate.uid !== ctx.uid
    || peerCertificate.publicKeySpkiB64 !== publicKeySpkiB64
    || peerCertificate.keyVersion !== keyVersion
    || !SAFE_HANDLE_PATTERN.test(peerCertificate.targetHandle)
    || !peerCertificate.targetHandle.startsWith("tgt_")
  ) {
    return jsonResponse({ error: "Peer certificate fields do not match registration payload." }, 400, ctx.corsHeaders);
  }

  const certValid = await verifyPeerDeviceCertificate({
    certificate: peerCertificate,
    identityKeySpkiB64,
  });
  if (!certValid) {
    return jsonResponse({ error: "Peer device certificate verification failed." }, 400, ctx.corsHeaders);
  }
  const identityKeyFingerprint = await computeSpkiSha256Hex(identityKeySpkiB64);

  const devicePath = `users/${ctx.uid}/devices/${deviceId}`;
  const challengePath = `users/${ctx.uid}/mediaChallenges/${challenge}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
    try {
      const [eligible, existingDoc, challengeDoc] = await Promise.all([
        verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, devicePath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, challengePath, ctx.fetchImpl, txId),
      ]);

      if (!eligible) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Account is not eligible." }, 403, ctx.corsHeaders);
      }

      if (!challengeDoc.exists || challengeDoc.data.uid !== ctx.uid || challengeDoc.data.used === true) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Invalid or already-consumed registration challenge." }, 403, ctx.corsHeaders);
      }
      const chExpIso = typeof challengeDoc.data.expiresAt === "string" ? challengeDoc.data.expiresAt : "";
      if (!chExpIso || ctx.nowMs >= Date.parse(chExpIso)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Registration challenge has expired." }, 403, ctx.corsHeaders);
      }
      const chAction = typeof challengeDoc.data.action === "string" ? challengeDoc.data.action : "";
      const chDeviceId = typeof challengeDoc.data.deviceId === "string" ? challengeDoc.data.deviceId : "";
      if ((chAction !== "device_register" && chAction !== "device_rotate_identity") || (chDeviceId && chDeviceId !== deviceId)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Challenge action or deviceId mismatch." }, 403, ctx.corsHeaders);
      }

      if (existingDoc.exists) {
        if (existingDoc.data.status === "revoked") {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          return jsonResponse({ error: "This device has been revoked." }, 403, ctx.corsHeaders);
        }

        const prevVersion = Number(existingDoc.data.keyVersion ?? 0);
        if (keyVersion <= prevVersion) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          return jsonResponse({ error: "Key version must strictly increase." }, 409, ctx.corsHeaders);
        }

        const storedIdentity = typeof existingDoc.data.identityKeySpkiB64 === "string"
          ? existingDoc.data.identityKeySpkiB64
          : "";
        if (!storedIdentity) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          return jsonResponse({ error: "Existing device has no pinned identity key." }, 409, ctx.corsHeaders);
        }

        if (identityKeySpkiB64 !== storedIdentity) {
          if (chAction !== "device_rotate_identity" || !previousIdentitySignatureB64) {
            await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
            return jsonResponse({
              error: "Identity key rotation requires authorization from the previously trusted identity key.",
              code: "identity_rotation_unauthorized",
            }, 403, ctx.corsHeaders);
          }
          const prevSigValid = await verifyDeviceKeySignature({
            identityKeySpkiB64: storedIdentity,
            keySignatureB64: previousIdentitySignatureB64,
            canonicalPayload: `cadux-device-identity-rotate-v2:${ctx.uid}:${deviceId}:${keyVersion}:${identityKeySpkiB64}:${publicKeySpkiB64}:${challenge}`,
          });
          if (!prevSigValid) {
            await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
            return jsonResponse({
              error: "Previous identity key signature verification failed.",
              code: "identity_rotation_invalid_signature",
            }, 403, ctx.corsHeaders);
          }
        }
      } else if (chAction !== "device_register") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Invalid challenge action for initial device registration." }, 403, ctx.corsHeaders);
      }

      const existingHandle = existingDoc.exists && typeof existingDoc.data.targetHandle === "string" && existingDoc.data.targetHandle
        ? existingDoc.data.targetHandle
        : "";
      const challengeHandle = typeof challengeDoc.data.pendingTargetHandle === "string"
        ? challengeDoc.data.pendingTargetHandle
        : "";
      const targetHandle = existingHandle || challengeHandle;
      if (!targetHandle || peerCertificate.targetHandle !== targetHandle) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "peerCertificate targetHandle does not match challenge-allocated targetHandle." }, 400, ctx.corsHeaders);
      }

      const createdAt = existingDoc.exists && typeof existingDoc.data.createdAt === "string"
        ? new Date(existingDoc.data.createdAt)
        : new Date(ctx.nowMs);

      const writes: Array<Record<string, unknown>> = [
        {
          update: {
            name: challengeDoc.name,
            fields: encodeFields({ used: true, usedAt: new Date(ctx.nowMs) }),
          },
          updateMask: { fieldPaths: ["used", "usedAt"] },
          ...(challengeDoc.updateTime ? { currentDocument: { updateTime: challengeDoc.updateTime } } : {}),
        },
        {
          update: {
            name: existingDoc.name,
            fields: encodeFields({
              deviceId,
              targetHandle,
              uid: ctx.uid,
              platform,
              deviceLabel,
              fcmTokenHash,
              publicKeyAlgorithm: "ECDH-P256",
              publicKeySpkiB64,
              identityKeyAlgorithm: "ECDSA-P256",
              identityKeySpkiB64,
              identityKeyFingerprint,
              peerCertificate,
              keySignatureB64,
              keyVersion,
              status: "active",
              createdAt,
              lastActiveAt: new Date(ctx.nowMs),
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          currentDocument: existingDoc.exists && existingDoc.updateTime
            ? { updateTime: existingDoc.updateTime }
            : { exists: false },
        },
      ];

      if (!existingHandle) {
        writes.push({
          update: {
            name: docResourceName(ctx.projectId, `media_target_handles/${targetHandle}`),
            fields: encodeFields({
              targetHandle,
              uid: ctx.uid,
              deviceId,
              createdAt: new Date(ctx.nowMs),
            }),
          },
          currentDocument: { exists: false },
        });
      }

      const commitRes = await commitWrites(ctx.projectId, ctx.accessToken, writes, txId, ctx.fetchImpl);
      if (!commitRes.ok) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        continue;
      }

      return jsonResponse({ ok: true, deviceId, targetHandle, identityKeyFingerprint, keyVersion, status: "active" }, 200, ctx.corsHeaders);
    } catch (err) {
      await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
      if (attempt === 4) throw err;
    }
  }
  return jsonResponse({ error: "Conflict registering device; please retry." }, 409, ctx.corsHeaders);
}

async function handleRegisterRecoveryKey(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const recoveryPublicKeySpkiB64 = typeof ctx.body.recoveryPublicKeySpkiB64 === "string"
    ? ctx.body.recoveryPublicKeySpkiB64.trim()
    : "";
  const identityKeySpkiB64 = typeof ctx.body.identityKeySpkiB64 === "string" ? ctx.body.identityKeySpkiB64.trim() : "";
  const keySignatureB64 = typeof ctx.body.keySignatureB64 === "string" ? ctx.body.keySignatureB64.trim() : "";
  const previousRecoverySignatureB64 = typeof ctx.body.previousRecoverySignatureB64 === "string"
    ? ctx.body.previousRecoverySignatureB64.trim()
    : "";
  const authorizingDeviceId = typeof ctx.body.authorizingDeviceId === "string" ? ctx.body.authorizingDeviceId.trim() : "";
  const challenge = typeof ctx.body.challenge === "string" ? ctx.body.challenge.trim() : "";
  const keyVersion = typeof ctx.body.keyVersion === "number" && Number.isInteger(ctx.body.keyVersion) && ctx.body.keyVersion >= 1
    ? ctx.body.keyVersion
    : -1;
  const peerCertificate = ctx.body.peerCertificate !== undefined
    ? parsePeerDeviceCertificate(ctx.body.peerCertificate)
    : null;

  if (!recoveryPublicKeySpkiB64 || !identityKeySpkiB64 || !keySignatureB64 || !SAFE_ID_PATTERN.test(challenge) || keyVersion < 1) {
    return jsonResponse({ error: "Invalid recovery key registration payload." }, 400, ctx.corsHeaders);
  }
  if (ctx.body.peerCertificate !== undefined && !peerCertificate) {
    return jsonResponse({ error: "Malformed peerCertificate on recovery key registration." }, 400, ctx.corsHeaders);
  }
  if (authorizingDeviceId && (!SAFE_ID_PATTERN.test(authorizingDeviceId) || isReservedDeviceId(authorizingDeviceId))) {
    return jsonResponse({ error: "Invalid authorizingDeviceId." }, 400, ctx.corsHeaders);
  }

  try {
    await validateEcdhP256Spki(recoveryPublicKeySpkiB64);
  } catch {
    return jsonResponse({ error: "Invalid ECDH P-256 recovery public key." }, 400, ctx.corsHeaders);
  }

  if (peerCertificate) {
    if (
      peerCertificate.uid !== ctx.uid
      || peerCertificate.targetHandle !== makeRecoveryHandle(ctx.uid)
      || peerCertificate.publicKeySpkiB64 !== recoveryPublicKeySpkiB64
      || peerCertificate.keyVersion !== keyVersion
    ) {
      return jsonResponse({ error: "Recovery peerCertificate fields do not match payload." }, 400, ctx.corsHeaders);
    }
    const certValid = await verifyPeerDeviceCertificate({
      certificate: peerCertificate,
      identityKeySpkiB64,
    });
    if (!certValid) {
      return jsonResponse({ error: "Recovery peerCertificate verification failed." }, 400, ctx.corsHeaders);
    }
  }
  const identityKeyFingerprint = await computeSpkiSha256Hex(identityKeySpkiB64);

  const recoveryPath = `users/${ctx.uid}/mediaRecovery/current`;
  const challengePath = `users/${ctx.uid}/mediaChallenges/${challenge}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
    try {
      const [eligible, existingRecoveryDoc, challengeDoc, authDeviceDoc] = await Promise.all([
        verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, recoveryPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, challengePath, ctx.fetchImpl, txId),
        authorizingDeviceId
          ? getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${authorizingDeviceId}`, ctx.fetchImpl, txId)
          : Promise.resolve(null),
      ]);

      if (!eligible) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Account is not eligible." }, 403, ctx.corsHeaders);
      }

      if (!challengeDoc.exists || challengeDoc.data.uid !== ctx.uid || challengeDoc.data.used === true) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Invalid or already-consumed recovery challenge." }, 403, ctx.corsHeaders);
      }
      const chExpIso = typeof challengeDoc.data.expiresAt === "string" ? challengeDoc.data.expiresAt : "";
      if (!chExpIso || ctx.nowMs >= Date.parse(chExpIso) || challengeDoc.data.action !== "recovery_register") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Invalid or expired recovery challenge." }, 403, ctx.corsHeaders);
      }

      if (existingRecoveryDoc.exists) {
        const prevVersion = Number(existingRecoveryDoc.data.keyVersion ?? 0);
        if (keyVersion <= prevVersion) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          return jsonResponse({ error: "Recovery key version must strictly increase." }, 409, ctx.corsHeaders);
        }
      }

      let authorized = false;
      const canonicalNew = `cadux-recovery-key-v2:${ctx.uid}:${keyVersion}:${recoveryPublicKeySpkiB64}:${challenge}`;

      // Path A: Signed by an already-trusted active device's pinned identity key.
      if (authDeviceDoc && authDeviceDoc.exists && authDeviceDoc.data.status === "active") {
        const pinnedDeviceIk = typeof authDeviceDoc.data.identityKeySpkiB64 === "string"
          ? authDeviceDoc.data.identityKeySpkiB64
          : "";
        if (pinnedDeviceIk && pinnedDeviceIk === identityKeySpkiB64) {
          authorized = await verifyDeviceKeySignature({
            identityKeySpkiB64: pinnedDeviceIk,
            keySignatureB64,
            canonicalPayload: canonicalNew,
          });
        }
      }

      // Path B: Rotation authorized by the previously trusted recovery authority key.
      if (!authorized && existingRecoveryDoc.exists && previousRecoverySignatureB64) {
        const prevRecoveryIk = typeof existingRecoveryDoc.data.identityKeySpkiB64 === "string"
          ? existingRecoveryDoc.data.identityKeySpkiB64
          : "";
        if (prevRecoveryIk) {
          const prevOk = await verifyDeviceKeySignature({
            identityKeySpkiB64: prevRecoveryIk,
            keySignatureB64: previousRecoverySignatureB64,
            canonicalPayload: `cadux-recovery-rotate-v2:${ctx.uid}:${keyVersion}:${recoveryPublicKeySpkiB64}:${identityKeySpkiB64}:${challenge}`,
          });
          const newOk = prevOk
            ? await verifyDeviceKeySignature({
                identityKeySpkiB64,
                keySignatureB64,
                canonicalPayload: canonicalNew,
              })
            : false;
          authorized = prevOk && newOk;
        }
      }

      if (!authorized) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({
          error: "Recovery key registration must be authorized by an active trusted device or previous recovery key.",
          code: "recovery_unauthorized",
        }, 403, ctx.corsHeaders);
      }

      const commitRes = await commitWrites(
        ctx.projectId,
        ctx.accessToken,
        [
          {
            update: {
              name: challengeDoc.name,
              fields: encodeFields({ used: true, usedAt: new Date(ctx.nowMs) }),
            },
            updateMask: { fieldPaths: ["used", "usedAt"] },
            ...(challengeDoc.updateTime ? { currentDocument: { updateTime: challengeDoc.updateTime } } : {}),
          },
          {
            update: {
              name: existingRecoveryDoc.name,
              fields: encodeFields({
                uid: ctx.uid,
                keyVersion,
                recoveryPublicKeySpkiB64,
                identityKeySpkiB64,
                identityKeyFingerprint,
                peerCertificate: peerCertificate ?? null,
                keySignatureB64,
                authorizingDeviceId: authorizingDeviceId || null,
                updatedAt: new Date(ctx.nowMs),
              }),
            },
            currentDocument: existingRecoveryDoc.exists && existingRecoveryDoc.updateTime
              ? { updateTime: existingRecoveryDoc.updateTime }
              : { exists: false },
          },
        ],
        txId,
        ctx.fetchImpl,
      );
      if (!commitRes.ok) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        continue;
      }

      return jsonResponse({ ok: true, keyVersion }, 200, ctx.corsHeaders);
    } catch (err) {
      await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
      if (attempt === 4) throw err;
    }
  }
  return jsonResponse({ error: "Conflict registering recovery key; please retry." }, 409, ctx.corsHeaders);
}

async function handleDeviceHeartbeat(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const deviceId = typeof ctx.body.deviceId === "string" ? ctx.body.deviceId.trim() : "";
  if (!SAFE_ID_PATTERN.test(deviceId) || isReservedDeviceId(deviceId)) {
    return jsonResponse({ error: "Invalid deviceId." }, 400, ctx.corsHeaders);
  }
  const [eligible, deviceDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${deviceId}`, ctx.fetchImpl),
  ]);
  if (!eligible) return jsonResponse({ error: "Account is not eligible." }, 403, ctx.corsHeaders);
  if (!deviceDoc.exists || deviceDoc.data.status !== "active") {
    return jsonResponse({ error: "Active device registration not found." }, 404, ctx.corsHeaders);
  }

  const res = await commitWrites(
    ctx.projectId,
    ctx.accessToken,
    [
      {
        update: {
          name: deviceDoc.name,
          fields: encodeFields({
            lastActiveAt: new Date(ctx.nowMs),
            updatedAt: new Date(ctx.nowMs),
          }),
        },
        updateMask: { fieldPaths: ["lastActiveAt", "updatedAt"] },
        ...(deviceDoc.updateTime ? { currentDocument: { updateTime: deviceDoc.updateTime } } : {}),
      },
    ],
    undefined,
    ctx.fetchImpl,
  );
  if (!res.ok) {
    return jsonResponse({ error: "Conflict updating device heartbeat." }, 409, ctx.corsHeaders);
  }
  return jsonResponse({ ok: true, deviceId }, 200, ctx.corsHeaders);
}

async function handleUnregisterDevice(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const deviceId = typeof ctx.body.deviceId === "string" ? ctx.body.deviceId.trim() : "";
  if (!SAFE_ID_PATTERN.test(deviceId) || isReservedDeviceId(deviceId)) {
    return jsonResponse({ error: "Invalid deviceId." }, 400, ctx.corsHeaders);
  }

  const [eligible, deviceDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${deviceId}`, ctx.fetchImpl),
  ]);
  if (!eligible) {
    return jsonResponse({ error: "Account is not eligible." }, 403, ctx.corsHeaders);
  }
  if (!deviceDoc.exists) {
    return jsonResponse({ ok: true, deviceId, prunedDeliveries: 0 }, 200, ctx.corsHeaders);
  }
  if (deviceDoc.data.status !== "revoked") {
    const res = await commitWrites(
      ctx.projectId,
      ctx.accessToken,
      [
        {
          update: {
            name: deviceDoc.name,
            fields: encodeFields({
              status: "signed_out",
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          updateMask: { fieldPaths: ["status", "updatedAt"] },
          ...(deviceDoc.updateTime ? { currentDocument: { updateTime: deviceDoc.updateTime } } : {}),
        },
      ],
      undefined,
      ctx.fetchImpl,
    );
    if (!res.ok) {
      return jsonResponse({ error: "Conflict signing out device." }, 409, ctx.corsHeaders);
    }
  }

  // Paginate across ALL conversations via __name__ cursor, and paginate all mediaMessages pages.
  const targetKey = makeTargetKey(ctx.uid, deviceId);
  let pruned = 0;
  let lastConvName: string | null = null;

  for (let convPage = 0; convPage < 40; convPage += 1) {
    const query: Record<string, unknown> = {
      from: [{ collectionId: "conversations" }],
      where: {
        fieldFilter: {
          field: { fieldPath: "memberIds" },
          op: "ARRAY_CONTAINS",
          value: { stringValue: ctx.uid },
        },
      },
      orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
      limit: 50,
    };
    if (lastConvName) {
      query.startAt = { values: [{ referenceValue: lastConvName }], before: false };
    }

    const convRows = await runStructuredQuery(ctx.projectId, ctx.accessToken, query, ctx.fetchImpl);
    if (convRows.length === 0) break;

    for (const conv of convRows) {
      lastConvName = conv.name;
      const convId = conv.id;
      let mediaPageToken: string | undefined;

      for (let mPage = 0; mPage < 40; mPage += 1) {
        const mediaPage = await listSubcollectionDocsPage(
          ctx.projectId,
          ctx.accessToken,
          `conversations/${convId}`,
          "mediaMessages",
          50,
          mediaPageToken,
          ctx.fetchImpl,
        );
        for (const mediaRow of mediaPage.docs) {
          if (mediaRow.data.status !== "available") continue;
          const result = await transitionDeliveryAndMaybePurge({
            projectId: ctx.projectId,
            accessToken: ctx.accessToken,
            b2: ctx.b2,
            prefix: ctx.prefix,
            conversationId: convId,
            mediaId: mediaRow.id,
            targetKey,
            nextDeliveryStatus: "stale_pruned",
            prunedReason: "device_signed_out",
            nowMs: ctx.nowMs,
            fetchImpl: ctx.fetchImpl,
          });
          if (result.transitioned) pruned += 1;
        }
        if (!mediaPage.nextPageToken) break;
        mediaPageToken = mediaPage.nextPageToken;
      }
    }

    if (convRows.length < 50) break;
  }

  return jsonResponse({ ok: true, deviceId, prunedDeliveries: pruned }, 200, ctx.corsHeaders);
}

async function resolveTargetPlan(params: {
  projectId: string;
  accessToken: string;
  senderUid: string;
  originDeviceId: string;
  memberIds: string[];
  staleCutoffMs: number;
  fetchImpl: typeof fetch;
  transactionId?: string;
}) {
  const { devices, recoveryKeysByUid, deletedUids } = await listConversationTargetKeys(
    params.projectId,
    params.accessToken,
    params.memberIds,
    params.staleCutoffMs,
    params.fetchImpl,
    params.transactionId,
  );

  const activeTargetDevices = devices.filter(
    (d) => !(d.uid === params.senderUid && d.deviceId === params.originDeviceId),
  );
  const recoveryTargets: Array<{
    uid: string;
    targetHandle: string;
    deliveryKey: string;
    keyVersion: number;
    recoveryPublicKeySpkiB64: string;
    identityKeySpkiB64: string;
    identityKeyFingerprint: string | null;
    peerCertificate: Record<string, unknown> | null;
  }> = [];
  const awaitingKeyUids: string[] = [];

  for (const memberUid of params.memberIds) {
    if (deletedUids.has(memberUid) || memberUid === params.senderUid) continue;
    const memberHasActiveDevice = activeTargetDevices.some((d) => d.uid === memberUid);
    const rec = recoveryKeysByUid[memberUid];
    if (rec) {
      recoveryTargets.push({
        uid: memberUid,
        targetHandle: makeRecoveryHandle(memberUid),
        deliveryKey: makeTargetKey(memberUid, RECOVERY_TARGET_SUFFIX),
        keyVersion: rec.keyVersion,
        recoveryPublicKeySpkiB64: rec.recoveryPublicKeySpkiB64,
        identityKeySpkiB64: rec.identityKeySpkiB64,
        identityKeyFingerprint: rec.identityKeyFingerprint,
        peerCertificate: rec.peerCertificate,
      });
    } else if (!memberHasActiveDevice) {
      awaitingKeyUids.push(memberUid);
    }
  }

  return {
    activeTargetDevices,
    recoveryTargets,
    awaitingKeyUids,
  };
}

async function handleListMediaTargets(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  limits: MediaLimits;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const originDeviceId = typeof ctx.body.originDeviceId === "string" ? ctx.body.originDeviceId.trim() : "";
  if (
    !SAFE_ID_PATTERN.test(conversationId)
    || !SAFE_ID_PATTERN.test(originDeviceId)
    || isReservedDeviceId(originDeviceId)
  ) {
    return jsonResponse({ error: "Invalid media targets request." }, 400, ctx.corsHeaders);
  }

  const [eligible, conversation, originDeviceDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${originDeviceId}`, ctx.fetchImpl),
  ]);
  if (!eligible || !conversation.exists || !conversation.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Not authorized for this conversation." }, 403, ctx.corsHeaders);
  }
  if (!originDeviceDoc.exists || originDeviceDoc.data.status !== "active") {
    return jsonResponse({ error: "Origin device must be actively registered." }, 403, ctx.corsHeaders);
  }

  const staleCutoffMs = ctx.nowMs - ctx.limits.deviceStaleSeconds * 1000;
  const plan = await resolveTargetPlan({
    projectId: ctx.projectId,
    accessToken: ctx.accessToken,
    senderUid: ctx.uid,
    originDeviceId,
    memberIds: conversation.memberIds,
    staleCutoffMs,
    fetchImpl: ctx.fetchImpl,
  });

  // Expose ONLY opaque targetHandle, public keys, fingerprint, and peerCertificate —
  // never peer deviceId, deviceLabel, lastActiveAt, fcmTokenHash, or registration challenge signatures.
  const targetDevices = await Promise.all(
    plan.activeTargetDevices.map(async (d) => ({
      uid: d.uid,
      targetHandle: d.targetHandle,
      keyVersion: d.keyVersion,
      publicKeySpkiB64: d.publicKeySpkiB64,
      identityKeySpkiB64: d.identityKeySpkiB64,
      identityKeyFingerprint: d.identityKeyFingerprint
        ?? (d.identityKeySpkiB64 ? await computeSpkiSha256Hex(d.identityKeySpkiB64) : null),
      peerCertificate: d.peerCertificate ?? null,
    })),
  );
  const recoveryTargets = await Promise.all(
    plan.recoveryTargets.map(async (r) => ({
      uid: r.uid,
      targetHandle: r.targetHandle,
      keyVersion: r.keyVersion,
      recoveryPublicKeySpkiB64: r.recoveryPublicKeySpkiB64,
      identityKeySpkiB64: r.identityKeySpkiB64,
      identityKeyFingerprint: r.identityKeyFingerprint
        ?? (r.identityKeySpkiB64 ? await computeSpkiSha256Hex(r.identityKeySpkiB64) : null),
      peerCertificate: r.peerCertificate ?? null,
    })),
  );

  return jsonResponse({
    ok: true,
    conversationId,
    targetDevices,
    recoveryTargets,
    awaitingKeyUids: plan.awaitingKeyUids,
  }, 200, ctx.corsHeaders);
}

async function handleListPendingGrants(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  limits: MediaLimits;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  if (!SAFE_ID_PATTERN.test(conversationId) || !SAFE_ID_PATTERN.test(mediaId)) {
    return jsonResponse({ error: "Invalid pending-grants request." }, 400, ctx.corsHeaders);
  }

  const [eligible, conv, mediaDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}/mediaMessages/${mediaId}`, ctx.fetchImpl),
  ]);
  if (!eligible || !conv.exists || !conv.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
  }
  if (!mediaDoc.exists || mediaDoc.data.senderId !== ctx.uid) {
    return jsonResponse({ error: "Forbidden or media not found." }, mediaDoc.exists ? 403 : 404, ctx.corsHeaders);
  }
  const expiresIso = typeof mediaDoc.data.expiresAt === "string" ? mediaDoc.data.expiresAt : "";
  const expiresMs = expiresIso ? Date.parse(expiresIso) : 0;
  if (mediaDoc.data.status !== "available" || (expiresMs > 0 && ctx.nowMs >= expiresMs)) {
    return jsonResponse({ error: "Media is no longer available." }, 410, ctx.corsHeaders);
  }

  const deliveries = await listSubcollectionDocs(
    ctx.projectId,
    ctx.accessToken,
    `conversations/${conversationId}/mediaMessages/${mediaId}`,
    "deviceDeliveries",
    50,
    ctx.fetchImpl,
  );
  const awaitingUids = deliveries
    .filter((d) => d.data.status === "pending_key" && typeof d.data.uid === "string" && conv.memberIds.includes(d.data.uid as string))
    .map((d) => d.data.uid as string);

  if (awaitingUids.length === 0) {
    return jsonResponse({ ok: true, pendingGrants: [] }, 200, ctx.corsHeaders);
  }

  const staleCutoffMs = ctx.nowMs - ctx.limits.deviceStaleSeconds * 1000;
  const { devices } = await listConversationTargetKeys(
    ctx.projectId,
    ctx.accessToken,
    awaitingUids,
    staleCutoffMs,
    ctx.fetchImpl,
  );

  const pendingGrants = await Promise.all(
    devices.map(async (d) => ({
      targetUid: d.uid,
      targetHandle: d.targetHandle,
      keyVersion: d.keyVersion,
      publicKeySpkiB64: d.publicKeySpkiB64,
      identityKeySpkiB64: d.identityKeySpkiB64,
      identityKeyFingerprint: d.identityKeyFingerprint
        ?? (d.identityKeySpkiB64 ? await computeSpkiSha256Hex(d.identityKeySpkiB64) : null),
      peerCertificate: d.peerCertificate ?? null,
    })),
  );

  return jsonResponse({
    ok: true,
    pendingGrants,
  }, 200, ctx.corsHeaders);
}

async function handleUploadInit(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  limits: MediaLimits;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const originDeviceId = typeof ctx.body.originDeviceId === "string" ? ctx.body.originDeviceId.trim() : "";
  const mediaCategory = ctx.body.mediaCategory as MediaCategory;
  const mimeType = typeof ctx.body.mimeType === "string" ? ctx.body.mimeType.trim() : "";
  const plaintextSizeBytes = Number(ctx.body.plaintextSizeBytes);
  const encryptedSizeBytes = Number(ctx.body.encryptedSizeBytes);
  const ciphertextSha256 = typeof ctx.body.ciphertextSha256 === "string" ? ctx.body.ciphertextSha256.trim() : "";
  const plaintextSha256 = typeof ctx.body.plaintextSha256 === "string" ? ctx.body.plaintextSha256.trim() : "";
  const isTransportMode = isTransportModeEnvelope(ctx.body.encryption, ctx.body.encryptionMode);

  const durCheck = validateOptionalNumericMeta(ctx.body.durationMs, 0, 86_400_000);
  const widthCheck = validateOptionalNumericMeta(ctx.body.width, 1, 32_768);
  const heightCheck = validateOptionalNumericMeta(ctx.body.height, 1, 32_768);
  if (!durCheck.valid || !widthCheck.valid || !heightCheck.valid) {
    return jsonResponse({ error: "Invalid media dimension or duration metadata." }, 400, ctx.corsHeaders);
  }

  let encryptedMetadata = null;
  let plainMediaMetadata: PlainMediaMetadata | null = null;
  if (isTransportMode) {
    try {
      plainMediaMetadata = validatePlainMediaMetadata(ctx.body.mediaMetadata, mimeType, {
        durationMs: durCheck.value,
        width: widthCheck.value,
        height: heightCheck.value,
      });
    } catch {
      return jsonResponse({ error: "Valid mediaMetadata (fileName, mimeType) is required for transport-mode upload." }, 400, ctx.corsHeaders);
    }
  } else {
    // Reject unencrypted captions, thumbnails, or plaintext fileName in E2EE mode to protect shared metadata.
    if (ctx.body.caption !== undefined || ctx.body.thumbB64 !== undefined || ctx.body.fileName !== undefined) {
      return jsonResponse({
        error: "Plaintext fileName, captions, and thumbnails are not allowed; use encryptedMetadata.",
      }, 400, ctx.corsHeaders);
    }
    try {
      encryptedMetadata = validateEncryptedMetadata(ctx.body.encryptedMetadata);
    } catch {
      return jsonResponse({ error: "Valid encryptedMetadata envelope is required." }, 400, ctx.corsHeaders);
    }
  }

  if (
    !SAFE_ID_PATTERN.test(conversationId)
    || !SAFE_ID_PATTERN.test(originDeviceId)
    || isReservedDeviceId(originDeviceId)
    || !ALLOWED_CATEGORIES.has(mediaCategory)
    || !isAllowedMimeType(mimeType)
    || !Number.isInteger(plaintextSizeBytes)
    || plaintextSizeBytes <= 0
    || plaintextSizeBytes > ctx.limits.maxFileBytes
    || !Number.isInteger(encryptedSizeBytes)
    || encryptedSizeBytes <= 0
    || encryptedSizeBytes > ctx.limits.maxFileBytes + MAX_UPLOAD_OVERHEAD_BYTES
    || !/^[a-f0-9]{64}$/i.test(ciphertextSha256)
    || !/^[a-f0-9]{64}$/i.test(plaintextSha256)
    || (isTransportMode && (
      encryptedSizeBytes !== plaintextSizeBytes
      || ciphertextSha256.toLowerCase() !== plaintextSha256.toLowerCase()
    ))
  ) {
    return jsonResponse({ error: "Invalid media upload initialization payload." }, 400, ctx.corsHeaders);
  }

  const staleCutoffMs = ctx.nowMs - ctx.limits.deviceStaleSeconds * 1000;
  const [eligible, conversation, originDeviceDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${originDeviceId}`, ctx.fetchImpl),
  ]);
  if (!eligible || !conversation.exists || !conversation.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Not authorized for this conversation." }, 403, ctx.corsHeaders);
  }
  const originLastIso = typeof originDeviceDoc.data.lastActiveAt === "string" ? originDeviceDoc.data.lastActiveAt : "";
  const originLastMs = originLastIso ? Date.parse(originLastIso) : 0;
  if (!originDeviceDoc.exists || originDeviceDoc.data.status !== "active" || !Number.isFinite(originLastMs) || originLastMs < staleCutoffMs) {
    return jsonResponse({ error: "Origin device must be actively registered." }, 403, ctx.corsHeaders);
  }
  if (conversation.disappearingAfterSeconds > 0) {
    return jsonResponse({ error: "Media sharing is unavailable while disappearing messages are active." }, 409, ctx.corsHeaders);
  }

  const plan = await resolveTargetPlan({
    projectId: ctx.projectId,
    accessToken: ctx.accessToken,
    senderUid: ctx.uid,
    originDeviceId,
    memberIds: conversation.memberIds,
    staleCutoffMs,
    fetchImpl: ctx.fetchImpl,
  });

  const expectedTargets = new Map<string, { keyVersion: number }>();
  const expectedTargetKeysSnapshot = new Map<string, string>();
  for (const dev of plan.activeTargetDevices) {
    expectedTargets.set(dev.targetHandle, { keyVersion: dev.keyVersion });
    expectedTargetKeysSnapshot.set(dev.targetHandle, `${dev.uid}:${dev.keyVersion}:${dev.publicKeySpkiB64}`);
  }
  if (!isTransportMode) {
    for (const rec of plan.recoveryTargets) {
      expectedTargets.set(rec.targetHandle, { keyVersion: rec.keyVersion });
      expectedTargetKeysSnapshot.set(rec.targetHandle, `${rec.uid}:${rec.keyVersion}:${rec.recoveryPublicKeySpkiB64}`);
    }
  }
  const initialAwaitingKeySet = new Set(plan.awaitingKeyUids);

  const validatedEncryption = isTransportMode
    ? null
    : await validateEncryptionEnvelope(ctx.body.encryption, expectedTargets);
  if (!isTransportMode && !validatedEncryption) {
    return jsonResponse({
      error: "Invalid or incomplete E2EE encryption envelope for active target devices.",
      code: "invalid_e2ee_envelope",
    }, 400, ctx.corsHeaders);
  }

  const deliveryWrites: Array<{
    targetKey: string;
    targetHandle: string | null;
    uid: string;
    deviceId: string;
    platform: string;
    status: "pending" | "standby" | "pending_key";
    isRecovery: boolean;
    wrappedKey: Record<string, unknown> | null;
  }> = [];

  for (const dev of plan.activeTargetDevices) {
    const wk = validatedEncryption ? validatedEncryption.wrappedKeys.get(dev.targetHandle)! : null;
    deliveryWrites.push({
      targetKey: makeTargetKey(dev.uid, dev.deviceId),
      targetHandle: dev.targetHandle,
      uid: dev.uid,
      deviceId: dev.deviceId,
      platform: dev.platform,
      status: "pending",
      isRecovery: false,
      wrappedKey: wk ? { ...wk } : null,
    });
  }
  if (!isTransportMode && validatedEncryption) {
    for (const rec of plan.recoveryTargets) {
      const memberHasActive = plan.activeTargetDevices.some((d) => d.uid === rec.uid);
      const wk = validatedEncryption.wrappedKeys.get(rec.targetHandle)!;
      deliveryWrites.push({
        targetKey: rec.deliveryKey,
        targetHandle: rec.targetHandle,
        uid: rec.uid,
        deviceId: RECOVERY_TARGET_SUFFIX,
        platform: "recovery",
        status: memberHasActive ? "standby" : "pending",
        isRecovery: true,
        wrappedKey: { ...wk },
      });
    }
  }
  for (const awaitingUid of plan.awaitingKeyUids) {
    deliveryWrites.push({
      targetKey: makeTargetKey(awaitingUid, AWAITING_KEY_SUFFIX),
      targetHandle: null,
      uid: awaitingUid,
      deviceId: AWAITING_KEY_SUFFIX,
      platform: "pending_device",
      status: "pending_key",
      isRecovery: false,
      wrappedKey: null,
    });
  }

  const pendingDeliveriesCount = deliveryWrites.filter((d) => d.status === "pending" || d.status === "pending_key").length;
  if (pendingDeliveriesCount === 0) {
    return jsonResponse({ error: "No conversation targets available." }, 422, ctx.corsHeaders);
  }

  // Always server-generate mediaId with CSPRNG to prevent cross-conversation ID targeting.
  const mediaId = createMediaId(ctx.nowMs);
  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const objectKey = buildMediaObjectKey(ctx.prefix, conversationId, mediaId);
  const partCount = Math.max(1, Math.ceil(encryptedSizeBytes / ctx.limits.chunkBytes));
  const expiresAt = new Date(ctx.nowMs + ctx.limits.retentionSeconds * 1000);
  const abandonAt = new Date(ctx.nowMs + ctx.limits.uploadAbandonSeconds * 1000);

  let mode: "single_put" | "multipart" = "single_put";
  let uploadId: string | null = null;
  let uploadUrl: string;
  let requiredHeaders: Record<string, string> = {};

  try {
    if (partCount === 1) {
      const presigned = await ctx.b2.presignSinglePut({
        objectKey,
        contentLength: encryptedSizeBytes,
        expiresInSeconds: ctx.limits.presignUploadTtlSeconds,
      });
      uploadUrl = presigned.url;
      requiredHeaders = presigned.requiredHeaders;
    } else {
      mode = "multipart";
      const created = await ctx.b2.createMultipartUpload({ objectKey });
      uploadId = created.uploadId;
      const firstPartSize = expectedPartSizeBytes(encryptedSizeBytes, ctx.limits.chunkBytes, 1, partCount);
      const part1 = await ctx.b2.presignUploadPart({
        objectKey,
        uploadId,
        partNumber: 1,
        contentLength: firstPartSize,
        expiresInSeconds: ctx.limits.presignUploadTtlSeconds,
      });
      uploadUrl = part1.url;
    }

    const targetUids = Array.from(new Set(deliveryWrites.filter((d) => d.status !== "standby").map((d) => d.uid)));
    const targetHandles = deliveryWrites.map((d) => d.targetHandle).filter((h): h is string => Boolean(h));

    const mediaDocName = docResourceName(ctx.projectId, `conversations/${conversationId}/mediaMessages/${mediaId}`);
    const internalDocName = docResourceName(ctx.projectId, `media_internal_state/${queueDocId}`);
    const expiryDocName = docResourceName(ctx.projectId, `media_expiry_queue/${queueDocId}`);
    const timeoutDocName = docResourceName(ctx.projectId, `media_upload_timeouts/${queueDocId}`);

    let committed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
      try {
        // Re-read all authorization-sensitive inputs inside the transaction before writing.
        const [txEligible, txConv, txOriginDeviceDoc] = await Promise.all([
          verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
          getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl, txId),
          getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${originDeviceId}`, ctx.fetchImpl, txId),
        ]);

        if (!txEligible || !txConv.exists || !txConv.memberIds.includes(ctx.uid)) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          if (uploadId) {
            await ctx.b2.abortMultipartUpload({ objectKey, uploadId }).catch(() => undefined);
          }
          return jsonResponse({ error: "Not authorized for this conversation." }, 403, ctx.corsHeaders);
        }

        if (txConv.disappearingAfterSeconds > 0) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          if (uploadId) {
            await ctx.b2.abortMultipartUpload({ objectKey, uploadId }).catch(() => undefined);
          }
          return jsonResponse({ error: "Media sharing is unavailable while disappearing messages are active." }, 409, ctx.corsHeaders);
        }

        const txOriginLastIso = typeof txOriginDeviceDoc.data.lastActiveAt === "string"
          ? txOriginDeviceDoc.data.lastActiveAt
          : "";
        const txOriginLastMs = txOriginLastIso ? Date.parse(txOriginLastIso) : 0;
        if (
          !txOriginDeviceDoc.exists
          || txOriginDeviceDoc.data.status !== "active"
          || !Number.isFinite(txOriginLastMs)
          || txOriginLastMs < staleCutoffMs
        ) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          if (uploadId) {
            await ctx.b2.abortMultipartUpload({ objectKey, uploadId }).catch(() => undefined);
          }
          return jsonResponse({ error: "Origin device is no longer active or authorized." }, 403, ctx.corsHeaders);
        }

        const txPlan = await resolveTargetPlan({
          projectId: ctx.projectId,
          accessToken: ctx.accessToken,
          senderUid: ctx.uid,
          originDeviceId,
          memberIds: txConv.memberIds,
          staleCutoffMs,
          fetchImpl: ctx.fetchImpl,
          transactionId: txId,
        });

        const txTargetKeysSnapshot = new Map<string, string>();
        for (const dev of txPlan.activeTargetDevices) {
          txTargetKeysSnapshot.set(dev.targetHandle, `${dev.uid}:${dev.keyVersion}:${dev.publicKeySpkiB64}`);
        }
        if (!isTransportMode) {
          for (const rec of txPlan.recoveryTargets) {
            txTargetKeysSnapshot.set(rec.targetHandle, `${rec.uid}:${rec.keyVersion}:${rec.recoveryPublicKeySpkiB64}`);
          }
        }
        const txAwaitingSet = new Set(txPlan.awaitingKeyUids);
        let targetsMatched =
          txTargetKeysSnapshot.size === expectedTargetKeysSnapshot.size
          && txAwaitingSet.size === initialAwaitingKeySet.size;
        if (targetsMatched) {
          for (const [handle, fingerprint] of expectedTargetKeysSnapshot.entries()) {
            if (txTargetKeysSnapshot.get(handle) !== fingerprint) {
              targetsMatched = false;
              break;
            }
          }
        }
        if (targetsMatched) {
          for (const awaitingUid of initialAwaitingKeySet) {
            if (!txAwaitingSet.has(awaitingUid)) {
              targetsMatched = false;
              break;
            }
          }
        }

        if (!targetsMatched) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          if (uploadId) {
            await ctx.b2.abortMultipartUpload({ objectKey, uploadId }).catch(() => undefined);
          }
          return jsonResponse({
            error: "Conversation membership or target device state changed during upload initialization; please refresh targets and retry.",
            code: "targets_changed_during_init",
          }, 409, ctx.corsHeaders);
        }

        const writes: Array<Record<string, unknown>> = [
          // Shared conversation media document: strictly safe metadata (no B2 keys, device IDs, FCM hashes, or peer wrapped keys).
          {
            update: {
              name: mediaDocName,
              fields: encodeFields({
                mediaId,
                conversationId,
                senderId: ctx.uid,
                mediaCategory,
                ...(isTransportMode ? { mimeType: plainMediaMetadata!.mimeType, mediaMetadata: plainMediaMetadata } : {}),
                encryptedMetadata,
                plaintextSizeBytes,
                encryptedSizeBytes,
                chunkSizeBytes: ctx.limits.chunkBytes,
                partCount,
                ciphertextSha256,
                plaintextSha256,
                encryptionHeader: isTransportMode
                  ? {
                      version: "cadux-media-transport-v1",
                      payloadCipher: "NONE-HTTPS-SSE-B2",
                      keyWrapAlg: "NONE",
                      baseNonceB64: "",
                    }
                  : {
                      version: validatedEncryption!.version,
                      payloadCipher: validatedEncryption!.payloadCipher,
                      keyWrapAlg: validatedEncryption!.keyWrapAlg,
                      baseNonceB64: validatedEncryption!.baseNonceB64,
                    },
                targetUids,
                pendingDeviceCount: pendingDeliveriesCount,
                status: "uploading",
                createdAt: new Date(ctx.nowMs),
                expiresAt,
                purgedAt: null,
              }),
            },
            currentDocument: { exists: false },
          },
          // Worker-only internal metadata: B2 object/upload state + sender origin device/FCM hash + abandonAt.
          {
            update: {
              name: internalDocName,
              fields: encodeFields({
                mediaId,
                conversationId,
                senderId: ctx.uid,
                originDeviceId,
                originFcmTokenHash: typeof txOriginDeviceDoc.data.fcmTokenHash === "string" ? txOriginDeviceDoc.data.fcmTokenHash : null,
                b2ObjectKey: objectKey,
                b2UploadId: uploadId,
                b2VersionId: null,
                b2ETag: null,
                targetHandles,
                status: "uploading",
                abandonAt,
                createdAt: new Date(ctx.nowMs),
              }),
            },
            currentDocument: { exists: false },
          },
          {
            update: {
              name: expiryDocName,
              fields: encodeFields({
                mediaId,
                conversationId,
                b2ObjectKey: objectKey,
                b2UploadId: uploadId,
                expiresAt,
              }),
            },
            currentDocument: { exists: false },
          },
          {
            update: {
              name: timeoutDocName,
              fields: encodeFields({
                mediaId,
                conversationId,
                b2ObjectKey: objectKey,
                b2UploadId: uploadId,
                abandonAt,
              }),
            },
            currentDocument: { exists: false },
          },
          ...deliveryWrites.map((dw) => ({
            update: {
              name: docResourceName(ctx.projectId, `conversations/${conversationId}/mediaMessages/${mediaId}/deviceDeliveries/${dw.targetKey}`),
              fields: encodeFields({
                targetKey: dw.targetKey,
                targetHandle: dw.targetHandle,
                uid: dw.uid,
                deviceId: dw.deviceId,
                platform: dw.platform,
                isSenderSyncCopy: dw.uid === ctx.uid,
                isRecoveryTarget: dw.isRecovery,
                status: dw.status,
                wrappedKey: dw.wrappedKey,
                createdAt: new Date(ctx.nowMs),
                ackedAt: null,
                prunedReason: null,
                updatedAt: new Date(ctx.nowMs),
              }),
            },
            currentDocument: { exists: false },
          })),
        ];

        const commitRes = await commitWrites(ctx.projectId, ctx.accessToken, writes, txId, ctx.fetchImpl);
        if (!commitRes.ok) {
          await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
          continue;
        }
        committed = true;
        break;
      } catch (txErr) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        if (attempt === 4) throw txErr;
      }
    }

    if (!committed) {
      if (uploadId) {
        await ctx.b2.abortMultipartUpload({ objectKey, uploadId }).catch(() => undefined);
      }
      return jsonResponse({ error: "Conflict initializing upload; please retry." }, 409, ctx.corsHeaders);
    }
  } catch (err) {
    if (uploadId) {
      await ctx.b2.abortMultipartUpload({ objectKey, uploadId }).catch(() => undefined);
    }
    throw err;
  }

  return jsonResponse({
    ok: true,
    mediaId,
    mode,
    partCount,
    chunkBytes: ctx.limits.chunkBytes,
    expiresInSeconds: ctx.limits.presignUploadTtlSeconds,
    expiresAtIso: expiresAt.toISOString(),
    uploadUrl,
    requiredHeaders,
    enrolledTargets: deliveryWrites
      .filter((d) => d.status !== "standby")
      .map((d) => ({
        uid: d.uid,
        targetHandle: d.targetHandle,
        status: d.status,
      })),
  }, 200, ctx.corsHeaders);
}

async function handleUploadPartUrl(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  limits: MediaLimits;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  const partNumber = Number(ctx.body.partNumber);
  const contentLength = ctx.body.contentLength;

  if (
    !SAFE_ID_PATTERN.test(conversationId)
    || !SAFE_ID_PATTERN.test(mediaId)
    || !Number.isInteger(partNumber)
    || partNumber < 1
    || partNumber > 200
  ) {
    return jsonResponse({ error: "Invalid upload part request." }, 400, ctx.corsHeaders);
  }
  if (typeof contentLength !== "number" || !Number.isInteger(contentLength) || contentLength <= 0) {
    return jsonResponse({ error: "Valid integer part contentLength is required." }, 400, ctx.corsHeaders);
  }

  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const [eligible, conv, mediaDoc, internalDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}/mediaMessages/${mediaId}`, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `media_internal_state/${queueDocId}`, ctx.fetchImpl),
  ]);
  if (!eligible || !conv.exists || !conv.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
  }
  if (!mediaDoc.exists) return jsonResponse({ error: "Media record not found." }, 404, ctx.corsHeaders);
  if (mediaDoc.data.senderId !== ctx.uid || mediaDoc.data.status !== "uploading") {
    return jsonResponse({ error: "Not authorized to upload parts for this media." }, 403, ctx.corsHeaders);
  }

  const expectedPartCount = Number(mediaDoc.data.partCount ?? 0);
  const encryptedSizeBytes = Number(mediaDoc.data.encryptedSizeBytes ?? 0);
  const chunkSizeBytes = Number(mediaDoc.data.chunkSizeBytes ?? ctx.limits.chunkBytes);
  if (expectedPartCount < 2 || partNumber > expectedPartCount) {
    return jsonResponse({ error: "Part number out of bounds for multipart upload." }, 400, ctx.corsHeaders);
  }
  const exactExpectedPartSize = expectedPartSizeBytes(encryptedSizeBytes, chunkSizeBytes, partNumber, expectedPartCount);
  if (contentLength !== exactExpectedPartSize || contentLength > ctx.limits.chunkBytes) {
    return jsonResponse({
      error: `Part contentLength (${contentLength}) does not match expected part size (${exactExpectedPartSize}).`,
    }, 400, ctx.corsHeaders);
  }

  const objectKey = typeof internalDoc.data.b2ObjectKey === "string" ? internalDoc.data.b2ObjectKey : "";
  const uploadId = typeof internalDoc.data.b2UploadId === "string" ? internalDoc.data.b2UploadId : "";
  if (!objectKey || !uploadId) {
    return jsonResponse({ error: "Multipart upload session is missing." }, 409, ctx.corsHeaders);
  }

  assertValidObjectKey(ctx.prefix, objectKey);
  const presigned = await ctx.b2.presignUploadPart({
    objectKey,
    uploadId,
    partNumber,
    contentLength,
    expiresInSeconds: ctx.limits.presignUploadTtlSeconds,
  });
  return jsonResponse({ ok: true, ...presigned }, 200, ctx.corsHeaders);
}

async function handleUploadStatus(ctx: {
  url: URL;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = ctx.url.searchParams.get("conversationId")?.trim() ?? "";
  const mediaId = ctx.url.searchParams.get("mediaId")?.trim() ?? "";
  if (!SAFE_ID_PATTERN.test(conversationId) || !SAFE_ID_PATTERN.test(mediaId)) {
    return jsonResponse({ error: "Invalid conversationId or mediaId." }, 400, ctx.corsHeaders);
  }
  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const [eligible, conv, mediaDoc, internalDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}/mediaMessages/${mediaId}`, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `media_internal_state/${queueDocId}`, ctx.fetchImpl),
  ]);
  if (!eligible || !conv.exists || !conv.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Forbidden." }, 403, ctx.corsHeaders);
  }
  if (!mediaDoc.exists) return jsonResponse({ error: "Not found." }, 404, ctx.corsHeaders);
  if (mediaDoc.data.senderId !== ctx.uid) return jsonResponse({ error: "Forbidden." }, 403, ctx.corsHeaders);

  const objectKey = typeof internalDoc.data.b2ObjectKey === "string" ? internalDoc.data.b2ObjectKey : "";
  const uploadId = typeof internalDoc.data.b2UploadId === "string" ? internalDoc.data.b2UploadId : "";
  const uploadedParts = uploadId && objectKey && mediaDoc.data.status === "uploading"
    ? await ctx.b2.listUploadedParts({ objectKey, uploadId })
    : [];

  return jsonResponse({
    ok: true,
    mediaId,
    status: mediaDoc.data.status,
    partCount: mediaDoc.data.partCount ?? 1,
    uploadedParts,
  }, 200, ctx.corsHeaders);
}

async function abortInvalidUploadWithClaim(params: {
  ctx: {
    projectId: string;
    accessToken: string;
    b2: B2StorageClient;
    prefix: string;
    nowMs: number;
    fetchImpl: typeof fetch;
  };
  conversationId: string;
  mediaId: string;
  objectKey: string;
  uploadId: string | null;
}): Promise<void> {
  const claim = await claimMediaForPurge({
    projectId: params.ctx.projectId,
    accessToken: params.ctx.accessToken,
    conversationId: params.conversationId,
    mediaId: params.mediaId,
    mode: "complete_validation_abort",
    nowMs: params.ctx.nowMs,
    fetchImpl: params.ctx.fetchImpl,
  });
  if (!claim.claimed) return;
  await executeB2PurgeJob({
    projectId: params.ctx.projectId,
    accessToken: params.ctx.accessToken,
    b2: params.ctx.b2,
    prefix: params.ctx.prefix,
    mediaId: params.mediaId,
    conversationId: params.conversationId,
    objectKey: claim.objectKey ?? params.objectKey,
    finalStatus: "aborted",
    uploadId: claim.uploadId !== undefined ? claim.uploadId : params.uploadId,
    purgeJobToken: claim.purgeJobToken,
    attempts: 0,
    nowMs: params.ctx.nowMs,
    fetchImpl: params.ctx.fetchImpl,
  });
}

async function handleUploadComplete(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  limits: MediaLimits;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  const expectedETagRaw = typeof ctx.body.eTag === "string" ? ctx.body.eTag : null;
  if (!SAFE_ID_PATTERN.test(conversationId) || !SAFE_ID_PATTERN.test(mediaId)) {
    return jsonResponse({ error: "Invalid media completion request." }, 400, ctx.corsHeaders);
  }

  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const [eligible, conv, mediaDoc, internalDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}/mediaMessages/${mediaId}`, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `media_internal_state/${queueDocId}`, ctx.fetchImpl),
  ]);
  if (!eligible || !conv.exists || !conv.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
  }
  if (!mediaDoc.exists || !internalDoc.exists) return jsonResponse({ error: "Media record not found." }, 404, ctx.corsHeaders);
  if (mediaDoc.data.senderId !== ctx.uid) return jsonResponse({ error: "Forbidden." }, 403, ctx.corsHeaders);
  if (mediaDoc.data.status === "available") {
    return jsonResponse({ ok: true, mediaId, status: "available", deduplicated: true }, 200, ctx.corsHeaders);
  }
  if (mediaDoc.data.status !== "uploading") {
    return jsonResponse({ error: "Media upload cannot be completed in its current state." }, 409, ctx.corsHeaders);
  }

  const initialExpiresIso = typeof mediaDoc.data.expiresAt === "string" ? mediaDoc.data.expiresAt : "";
  if (initialExpiresIso && ctx.nowMs >= Date.parse(initialExpiresIso)) {
    return jsonResponse({ error: "Media upload expired before completion." }, 410, ctx.corsHeaders);
  }
  const initialAbandonIso = typeof internalDoc.data.abandonAt === "string" ? internalDoc.data.abandonAt : "";
  if (initialAbandonIso && ctx.nowMs >= Date.parse(initialAbandonIso)) {
    return jsonResponse({
      error: "Media upload window elapsed; upload can no longer be completed.",
      code: "upload_window_elapsed",
    }, 410, ctx.corsHeaders);
  }

  const objectKey = assertValidObjectKey(
    ctx.prefix,
    typeof internalDoc.data.b2ObjectKey === "string" ? internalDoc.data.b2ObjectKey : "",
  );
  const uploadId = typeof internalDoc.data.b2UploadId === "string" ? internalDoc.data.b2UploadId : null;
  const expectedPartCount = Number(mediaDoc.data.partCount ?? 1);
  const expectedSize = Number(mediaDoc.data.encryptedSizeBytes ?? 0);
  const chunkSizeBytes = Number(mediaDoc.data.chunkSizeBytes ?? ctx.limits.chunkBytes);
  let completedETag: string | null = null;
  let completedVersionId: string | null = null;

  if (uploadId) {
    const rawParts = Array.isArray(ctx.body.parts) ? ctx.body.parts : [];
    const parts = rawParts.filter((p): p is { partNumber: number; eTag: string } =>
      Boolean(p)
      && typeof (p as { partNumber?: unknown }).partNumber === "number"
      && Number.isInteger((p as { partNumber: number }).partNumber)
      && typeof (p as { eTag?: unknown }).eTag === "string"
      && (p as { eTag: string }).eTag.trim().length > 0,
    );
    const seen = new Set(parts.map((p) => p.partNumber));
    if (parts.length !== expectedPartCount || seen.size !== expectedPartCount) {
      return jsonResponse({ error: "Multipart parts count mismatch." }, 400, ctx.corsHeaders);
    }
    for (let i = 1; i <= expectedPartCount; i += 1) {
      if (!seen.has(i)) {
        return jsonResponse({ error: `Missing multipart part ${i}.` }, 400, ctx.corsHeaders);
      }
    }

    // Verify actual uploaded parts & sizes in B2 BEFORE completing the multipart upload.
    const uploadedParts = await ctx.b2.listUploadedParts({ objectKey, uploadId });
    const uploadedByNum = new Map(uploadedParts.map((p) => [p.partNumber, p]));
    let totalActualSize = 0;

    for (const clientPart of parts) {
      const actual = uploadedByNum.get(clientPart.partNumber);
      if (!actual) {
        return jsonResponse({ error: `Part ${clientPart.partNumber} has not been uploaded to Backblaze B2.` }, 400, ctx.corsHeaders);
      }
      const expectedPartBytes = expectedPartSizeBytes(expectedSize, chunkSizeBytes, clientPart.partNumber, expectedPartCount);
      if (actual.size !== expectedPartBytes || actual.size > ctx.limits.chunkBytes) {
        await abortInvalidUploadWithClaim({
          ctx,
          conversationId,
          mediaId,
          objectKey,
          uploadId,
        });
        return jsonResponse({ error: `Part ${clientPart.partNumber} actual size mismatch in Backblaze B2; upload aborted.` }, 409, ctx.corsHeaders);
      }
      const actualETag = normalizeETag(actual.eTag);
      const clientETag = normalizeETag(clientPart.eTag);
      if (!actualETag || actualETag !== clientETag) {
        return jsonResponse({ error: `Part ${clientPart.partNumber} ETag mismatch.` }, 409, ctx.corsHeaders);
      }
      totalActualSize += actual.size;
    }

    if (uploadedParts.length !== expectedPartCount || totalActualSize !== expectedSize) {
      await abortInvalidUploadWithClaim({
        ctx,
        conversationId,
        mediaId,
        objectKey,
        uploadId,
      });
      return jsonResponse({ error: "Multipart upload total size or extra-part mismatch; upload aborted." }, 409, ctx.corsHeaders);
    }

    const completed = await ctx.b2.completeMultipartUpload({ objectKey, uploadId, parts });
    completedVersionId = completed.versionId;
    completedETag = completed.eTag;
  }

  const head = await ctx.b2.headObject({ objectKey, versionId: completedVersionId ?? undefined });
  const verifiedVersionId = completedVersionId ?? head.versionId;
  const verifiedETag = normalizeETag(completedETag ?? head.eTag);
  const clientExpectedETag = normalizeETag(expectedETagRaw);

  const invalidObject =
    !head.exists
    || !verifiedVersionId
    || !verifiedETag
    || head.contentLength !== expectedSize
    || head.contentLength > ctx.limits.maxFileBytes + MAX_UPLOAD_OVERHEAD_BYTES
    || head.serverSideEncryption !== "AES256"
    || (clientExpectedETag !== null && clientExpectedETag !== verifiedETag);

  if (invalidObject) {
    await abortInvalidUploadWithClaim({
      ctx,
      conversationId,
      mediaId,
      objectKey,
      uploadId,
    });
    return jsonResponse({
      error: "Uploaded object failed size, ETag, SSE-B2, or VersionId verification in Backblaze B2; upload aborted.",
    }, 409, ctx.corsHeaders);
  }

  // Transactionally transition "uploading" -> "available" with preconditions so concurrent /abort or /delete cannot be overwritten.
  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const internalPath = `media_internal_state/${queueDocId}`;
  const convPath = `conversations/${conversationId}`;
  const timeoutPath = `media_upload_timeouts/${queueDocId}`;
  const expiryPath = `media_expiry_queue/${queueDocId}`;
  const mediaCategory = typeof mediaDoc.data.mediaCategory === "string" ? mediaDoc.data.mediaCategory : "document";
  const completedExpiresAt = new Date(ctx.nowMs + ctx.limits.retentionSeconds * 1000);

  let originFcmTokenHash: string | null = null;
  let currentMemberIds: string[] = [];
  let convKind = conv.kind;
  let convTitle = conv.title || "Cadux";
  let snapshotUids: string[] = [];
  let committed = false;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
    try {
      const [txEligible, txMediaDoc, txInternalDoc, txConvDoc, txTimeoutDoc, txExpiryDoc] = await Promise.all([
        verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, mediaPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, internalPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, convPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, timeoutPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, expiryPath, ctx.fetchImpl, txId),
      ]);

      currentMemberIds = Array.isArray(txConvDoc.data.memberIds)
        ? (txConvDoc.data.memberIds as unknown[]).filter((m): m is string => typeof m === "string" && m.length > 0)
        : [];
      if (!txEligible || !txConvDoc.exists || !currentMemberIds.includes(ctx.uid)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
      }
      if (!txMediaDoc.exists || !txInternalDoc.exists || txMediaDoc.data.senderId !== ctx.uid) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Media record missing or forbidden." }, 404, ctx.corsHeaders);
      }
      const txExpIso = typeof txMediaDoc.data.expiresAt === "string" ? txMediaDoc.data.expiresAt : "";
      if (txMediaDoc.data.status === "available") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({
          ok: true,
          mediaId,
          status: "available",
          deduplicated: true,
          expiresAtIso: txExpIso || null,
        }, 200, ctx.corsHeaders);
      }
      if (txMediaDoc.data.status !== "uploading") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({
          error: `Media upload cannot complete from status '${String(txMediaDoc.data.status)}'.`,
          code: "invalid_completion_state",
        }, 409, ctx.corsHeaders);
      }

      if (txExpIso && ctx.nowMs >= Date.parse(txExpIso)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Media upload expired before completion." }, 410, ctx.corsHeaders);
      }

      const txAbandonIso = typeof txInternalDoc.data.abandonAt === "string"
        ? txInternalDoc.data.abandonAt
        : txTimeoutDoc.exists && typeof txTimeoutDoc.data.abandonAt === "string"
          ? txTimeoutDoc.data.abandonAt
          : "";
      if (txAbandonIso && ctx.nowMs >= Date.parse(txAbandonIso)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({
          error: "Media upload window elapsed; upload can no longer be completed.",
          code: "upload_window_elapsed",
        }, 410, ctx.corsHeaders);
      }

      convKind = typeof txConvDoc.data.kind === "string" ? txConvDoc.data.kind : "direct";
      convTitle = typeof txConvDoc.data.title === "string" && txConvDoc.data.title ? txConvDoc.data.title : "Cadux";
      originFcmTokenHash = typeof txInternalDoc.data.originFcmTokenHash === "string"
        ? txInternalDoc.data.originFcmTokenHash
        : null;
      snapshotUids = Array.isArray(txMediaDoc.data.targetUids)
        ? txMediaDoc.data.targetUids.filter((u): u is string => typeof u === "string" && SAFE_UID_PATTERN.test(u))
        : [];

      const writes: Array<Record<string, unknown>> = [
        {
          update: {
            name: txMediaDoc.name,
            fields: encodeFields({
              status: "available",
              expiresAt: completedExpiresAt,
            }),
          },
          updateMask: { fieldPaths: ["status", "expiresAt"] },
          ...(txMediaDoc.updateTime ? { currentDocument: { updateTime: txMediaDoc.updateTime } } : {}),
        },
        {
          update: {
            name: txInternalDoc.name,
            fields: encodeFields({
              status: "available",
              b2UploadId: null,
              b2VersionId: verifiedVersionId,
              b2ETag: verifiedETag,
            }),
          },
          updateMask: { fieldPaths: ["status", "b2UploadId", "b2VersionId", "b2ETag"] },
          ...(txInternalDoc.updateTime ? { currentDocument: { updateTime: txInternalDoc.updateTime } } : {}),
        },
        {
          update: {
            name: txConvDoc.name,
            fields: encodeFields({
              updatedAt: new Date(ctx.nowMs),
              lastMedia: {
                mediaId,
                mediaCategory,
                senderId: ctx.uid,
                createdAt: new Date(ctx.nowMs),
              },
            }),
          },
          updateMask: { fieldPaths: ["updatedAt", "lastMedia"] },
          ...(txConvDoc.updateTime ? { currentDocument: { updateTime: txConvDoc.updateTime } } : {}),
        },
      ];

      if (txExpiryDoc.exists && txExpiryDoc.data.conversationId === conversationId && txExpiryDoc.data.mediaId === mediaId) {
        writes.push({
          update: {
            name: txExpiryDoc.name,
            fields: encodeFields({
              expiresAt: completedExpiresAt,
            }),
          },
          updateMask: { fieldPaths: ["expiresAt"] },
          ...(txExpiryDoc.updateTime ? { currentDocument: { updateTime: txExpiryDoc.updateTime } } : {}),
        });
      }

      if (txTimeoutDoc.exists && txTimeoutDoc.data.conversationId === conversationId && txTimeoutDoc.data.mediaId === mediaId) {
        writes.push({
          delete: txTimeoutDoc.name,
          ...(txTimeoutDoc.updateTime ? { currentDocument: { updateTime: txTimeoutDoc.updateTime } } : {}),
        });
      }

      const res = await commitWrites(ctx.projectId, ctx.accessToken, writes, txId, ctx.fetchImpl);
      if (!res.ok) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        continue;
      }
      committed = true;
      break;
    } catch (err) {
      await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
      if (attempt === 4) throw err;
    }
  }

  if (!committed) {
    return jsonResponse({ error: "Conflict completing upload; please retry." }, 409, ctx.corsHeaders);
  }

  await dispatchMediaAvailableFcm({
    projectId: ctx.projectId,
    accessToken: ctx.accessToken,
    recipientUids: snapshotUids,
    currentMemberIds,
    conversationId,
    mediaId,
    senderId: ctx.uid,
    originFcmTokenHash,
    mediaCategory,
    isGroup: convKind === "group",
    conversationTitle: convTitle,
    fetchImpl: ctx.fetchImpl,
  }).catch(() => undefined);

  return jsonResponse({
    ok: true,
    mediaId,
    status: "available",
    b2VersionId: verifiedVersionId,
    expiresAtIso: completedExpiresAt.toISOString(),
  }, 200, ctx.corsHeaders);
}

async function handleUploadAbort(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  if (!SAFE_ID_PATTERN.test(conversationId) || !SAFE_ID_PATTERN.test(mediaId)) {
    return jsonResponse({ error: "Invalid abort request." }, 400, ctx.corsHeaders);
  }

  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const internalPath = `media_internal_state/${queueDocId}`;
  const purgePath = `media_purge_jobs/${queueDocId}`;
  const timeoutPath = `media_upload_timeouts/${queueDocId}`;
  let objectKey = "";
  let uploadId: string | null = null;
  let purgeJobToken = "";
  let committed = false;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
    try {
      const [eligible, convDoc, mediaDoc, internalDoc, purgeDoc, timeoutDoc] = await Promise.all([
        verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}`, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, mediaPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, internalPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, purgePath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, timeoutPath, ctx.fetchImpl, txId),
      ]);
      const members = Array.isArray(convDoc.data.memberIds) ? (convDoc.data.memberIds as unknown[]) : [];
      if (!eligible || !convDoc.exists || !members.includes(ctx.uid)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
      }
      if (!mediaDoc.exists) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Media not found." }, 404, ctx.corsHeaders);
      }
      if (mediaDoc.data.senderId !== ctx.uid) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Forbidden." }, 403, ctx.corsHeaders);
      }
      if (mediaDoc.data.status === "aborted") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ ok: true, idempotent: true, status: "aborted" }, 200, ctx.corsHeaders);
      }
      if (mediaDoc.data.status !== "uploading" || purgeDoc.exists) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({
          error: `Upload cannot be aborted from status '${String(mediaDoc.data.status)}'.`,
          code: "invalid_abort_state",
        }, 409, ctx.corsHeaders);
      }

      objectKey = typeof internalDoc.data.b2ObjectKey === "string" ? internalDoc.data.b2ObjectKey : "";
      uploadId = typeof internalDoc.data.b2UploadId === "string" ? internalDoc.data.b2UploadId : null;
      if (!objectKey) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ ok: true, idempotent: true }, 200, ctx.corsHeaders);
      }

      purgeJobToken = createPurgeJobToken();
      const abortWrites: Array<Record<string, unknown>> = [
        {
          update: {
            name: mediaDoc.name,
            fields: encodeFields({
              status: "purging",
              purgeReason: "aborted",
              purgeJobToken,
            }),
          },
          updateMask: { fieldPaths: ["status", "purgeReason", "purgeJobToken"] },
          ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
        },
        {
          update: {
            name: docResourceName(ctx.projectId, purgePath),
            fields: encodeFields({
              mediaId,
              conversationId,
              b2ObjectKey: objectKey,
              reason: "aborted",
              uploadId,
              purgeJobToken,
              attempts: 0,
              nextRetryAt: new Date(ctx.nowMs),
              createdAt: new Date(ctx.nowMs),
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          currentDocument: { exists: false },
        },
      ];

      if (internalDoc.exists) {
        abortWrites.push({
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
      if (timeoutDoc.exists && timeoutDoc.data.conversationId === conversationId && timeoutDoc.data.mediaId === mediaId) {
        abortWrites.push({
          delete: timeoutDoc.name,
          ...(timeoutDoc.updateTime ? { currentDocument: { updateTime: timeoutDoc.updateTime } } : {}),
        });
      }

      const res = await commitWrites(
        ctx.projectId,
        ctx.accessToken,
        abortWrites,
        txId,
        ctx.fetchImpl,
      );
      if (!res.ok) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        continue;
      }
      committed = true;
      break;
    } catch (err) {
      await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
      if (attempt === 4) throw err;
    }
  }

  if (!committed) {
    return jsonResponse({ error: "Conflict aborting upload; please retry." }, 409, ctx.corsHeaders);
  }

  const purgeRes = await executeB2PurgeJob({
    projectId: ctx.projectId,
    accessToken: ctx.accessToken,
    b2: ctx.b2,
    prefix: ctx.prefix,
    mediaId,
    conversationId,
    objectKey,
    finalStatus: "aborted",
    uploadId,
    purgeJobToken,
    attempts: 0,
    nowMs: ctx.nowMs,
    fetchImpl: ctx.fetchImpl,
  });
  return jsonResponse({ ok: true, aborted: true, purged: purgeRes.purged }, 200, ctx.corsHeaders);
}

async function handleClaimDeviceDelivery(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  const deviceId = typeof ctx.body.deviceId === "string" ? ctx.body.deviceId.trim() : "";
  if (
    !SAFE_ID_PATTERN.test(conversationId)
    || !SAFE_ID_PATTERN.test(mediaId)
    || !SAFE_ID_PATTERN.test(deviceId)
    || isReservedDeviceId(deviceId)
  ) {
    return jsonResponse({ error: "Invalid claim-device request." }, 400, ctx.corsHeaders);
  }

  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const deviceTargetKey = makeTargetKey(ctx.uid, deviceId);
  const recoveryTargetKey = makeTargetKey(ctx.uid, RECOVERY_TARGET_SUFFIX);
  const awaitingTargetKey = makeTargetKey(ctx.uid, AWAITING_KEY_SUFFIX);
  const deviceDeliveryPath = `${mediaPath}/deviceDeliveries/${deviceTargetKey}`;
  const recoveryDeliveryPath = `${mediaPath}/deviceDeliveries/${recoveryTargetKey}`;
  const awaitingDeliveryPath = `${mediaPath}/deviceDeliveries/${awaitingTargetKey}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
    try {
      const [eligible, convDoc, deviceDoc, mediaDoc, deviceDeliveryDoc, recoveryDeliveryDoc, awaitingDeliveryDoc] = await Promise.all([
        verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}`, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${deviceId}`, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, mediaPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, deviceDeliveryPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, recoveryDeliveryPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, awaitingDeliveryPath, ctx.fetchImpl, txId),
      ]);

      const members = Array.isArray(convDoc.data.memberIds) ? (convDoc.data.memberIds as unknown[]) : [];
      if (!eligible || !convDoc.exists || !members.includes(ctx.uid)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
      }
      if (!deviceDoc.exists || deviceDoc.data.status !== "active") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Device must be active to claim media." }, 403, ctx.corsHeaders);
      }

      const expiresIso = typeof mediaDoc.data.expiresAt === "string" ? mediaDoc.data.expiresAt : "";
      const expiresMs = expiresIso ? Date.parse(expiresIso) : 0;
      if (!mediaDoc.exists || mediaDoc.data.status !== "available" || (expiresMs > 0 && ctx.nowMs >= expiresMs)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Media is no longer available." }, 410, ctx.corsHeaders);
      }

      if (deviceDeliveryDoc.exists && deviceDeliveryDoc.data.status !== "stale_pruned") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ ok: true, idempotent: true, status: deviceDeliveryDoc.data.status }, 200, ctx.corsHeaders);
      }

      const header = mediaDoc.data.encryptionHeader as Record<string, unknown> | undefined;
      const isTransportMedia = header?.version === "cadux-media-transport-v1";
      const recoveryWrappedKey = recoveryDeliveryDoc.exists ? recoveryDeliveryDoc.data.wrappedKey : null;
      if (!isTransportMedia && !recoveryWrappedKey) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "No E2EE recovery key exists for this media; awaiting sender grant." }, 409, ctx.corsHeaders);
      }

      const revivingStale = deviceDeliveryDoc.exists && deviceDeliveryDoc.data.status === "stale_pruned";
      const writes: Array<Record<string, unknown>> = [
        revivingStale
          ? {
              update: {
                name: deviceDeliveryDoc.name,
                fields: encodeFields({
                  targetHandle: typeof deviceDoc.data.targetHandle === "string" ? deviceDoc.data.targetHandle : null,
                  status: "pending",
                  wrappedKey: isTransportMedia ? null : recoveryWrappedKey,
                  ackedAt: null,
                  prunedReason: null,
                  updatedAt: new Date(ctx.nowMs),
                }),
              },
              updateMask: { fieldPaths: ["targetHandle", "status", "wrappedKey", "ackedAt", "prunedReason", "updatedAt"] },
              ...(deviceDeliveryDoc.updateTime ? { currentDocument: { updateTime: deviceDeliveryDoc.updateTime } } : {}),
            }
          : {
              update: {
                name: deviceDeliveryDoc.name,
                fields: encodeFields({
                  targetKey: deviceTargetKey,
                  targetHandle: typeof deviceDoc.data.targetHandle === "string" ? deviceDoc.data.targetHandle : null,
                  uid: ctx.uid,
                  deviceId,
                  platform: deviceDoc.data.platform === "android" ? "android" : "web",
                  isSenderSyncCopy: mediaDoc.data.senderId === ctx.uid,
                  isRecoveryTarget: false,
                  status: "pending",
                  wrappedKey: isTransportMedia ? null : recoveryWrappedKey,
                  createdAt: new Date(ctx.nowMs),
                  ackedAt: null,
                  prunedReason: null,
                  updatedAt: new Date(ctx.nowMs),
                }),
              },
              currentDocument: { exists: false },
            },
      ];

      let deltaPending = 1;
      if (!isTransportMedia && recoveryDeliveryDoc.exists && recoveryDeliveryDoc.data.status === "pending") {
        deltaPending = 0;
        writes.push({
          update: {
            name: recoveryDeliveryDoc.name,
            fields: encodeFields({
              status: "claimed",
              prunedReason: `claimed_by_${deviceId}`,
              wrappedKey: null,
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          updateMask: { fieldPaths: ["status", "prunedReason", "wrappedKey", "updatedAt"] },
          ...(recoveryDeliveryDoc.updateTime ? { currentDocument: { updateTime: recoveryDeliveryDoc.updateTime } } : {}),
        });
      } else if (isTransportMedia && awaitingDeliveryDoc.exists && awaitingDeliveryDoc.data.status === "pending_key") {
        deltaPending = 0;
        writes.push({
          update: {
            name: awaitingDeliveryDoc.name,
            fields: encodeFields({
              status: "claimed",
              prunedReason: `claimed_by_${deviceId}`,
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          updateMask: { fieldPaths: ["status", "prunedReason", "updatedAt"] },
          ...(awaitingDeliveryDoc.updateTime ? { currentDocument: { updateTime: awaitingDeliveryDoc.updateTime } } : {}),
        });
      }

      const nextPending = Number(mediaDoc.data.pendingDeviceCount ?? 0) + deltaPending;
      writes.push({
        update: {
          name: mediaDoc.name,
          fields: encodeFields({ pendingDeviceCount: nextPending }),
        },
        updateMask: { fieldPaths: ["pendingDeviceCount"] },
        ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
      });

      const res = await commitWrites(ctx.projectId, ctx.accessToken, writes, txId, ctx.fetchImpl);
      if (!res.ok) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        continue;
      }
      return jsonResponse({ ok: true, claimed: true }, 200, ctx.corsHeaders);
    } catch (err) {
      await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
      if (attempt === 4) throw err;
    }
  }
  return jsonResponse({ error: "Conflict claiming media for device." }, 409, ctx.corsHeaders);
}

async function handleGrantDeviceKey(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  const targetUid = typeof ctx.body.targetUid === "string" ? ctx.body.targetUid.trim() : "";
  const targetHandle = typeof ctx.body.targetHandle === "string" ? ctx.body.targetHandle.trim() : "";
  const wrappedKeyRaw = ctx.body.wrappedKey;

  if (
    !SAFE_ID_PATTERN.test(conversationId)
    || !SAFE_ID_PATTERN.test(mediaId)
    || !SAFE_UID_PATTERN.test(targetUid)
    || !SAFE_HANDLE_PATTERN.test(targetHandle)
    || !targetHandle.startsWith("tgt_")
    || !wrappedKeyRaw
    || typeof wrappedKeyRaw !== "object"
  ) {
    return jsonResponse({ error: "Invalid grant-device-key payload." }, 400, ctx.corsHeaders);
  }

  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const awaitingKey = makeTargetKey(targetUid, AWAITING_KEY_SUFFIX);
  const awaitingPath = `${mediaPath}/deviceDeliveries/${awaitingKey}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
    try {
      const [eligible, convDoc, handleDoc, mediaDoc, awaitingDoc] = await Promise.all([
        verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}`, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, `media_target_handles/${targetHandle}`, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, mediaPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, awaitingPath, ctx.fetchImpl, txId),
      ]);

      const members = Array.isArray(convDoc.data.memberIds) ? (convDoc.data.memberIds as unknown[]) : [];
      if (!eligible || !convDoc.exists || !members.includes(ctx.uid) || !members.includes(targetUid)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
      }

      if (!handleDoc.exists || handleDoc.data.uid !== targetUid || typeof handleDoc.data.deviceId !== "string") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Target handle not found for recipient." }, 404, ctx.corsHeaders);
      }
      const targetDeviceId = handleDoc.data.deviceId;
      const targetDeviceDoc = await getFirestoreDocument(
        ctx.projectId,
        ctx.accessToken,
        `users/${targetUid}/devices/${targetDeviceId}`,
        ctx.fetchImpl,
        txId,
      );
      if (!targetDeviceDoc.exists || targetDeviceDoc.data.status !== "active") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Target device is not active." }, 404, ctx.corsHeaders);
      }

      const expectedVersion = Number(targetDeviceDoc.data.keyVersion ?? 1);
      const validWrappedKey = await validateWrappedKeyEntry(wrappedKeyRaw, expectedVersion);
      if (!validWrappedKey) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Invalid wrappedKey or keyVersion mismatch for target device." }, 400, ctx.corsHeaders);
      }

      const expiresIso = typeof mediaDoc.data.expiresAt === "string" ? mediaDoc.data.expiresAt : "";
      const expiresMs = expiresIso ? Date.parse(expiresIso) : 0;
      if (!mediaDoc.exists || mediaDoc.data.status !== "available" || (expiresMs > 0 && ctx.nowMs >= expiresMs)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Media is no longer available." }, 410, ctx.corsHeaders);
      }
      if (mediaDoc.data.senderId !== ctx.uid) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Only the sender can grant device keys." }, 403, ctx.corsHeaders);
      }

      const targetKey = makeTargetKey(targetUid, targetDeviceId);
      const deliveryPath = `${mediaPath}/deviceDeliveries/${targetKey}`;
      const deliveryDoc = await getFirestoreDocument(ctx.projectId, ctx.accessToken, deliveryPath, ctx.fetchImpl, txId);
      if (deliveryDoc.exists) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ ok: true, idempotent: true }, 200, ctx.corsHeaders);
      }

      const writes: Array<Record<string, unknown>> = [
        {
          update: {
            name: deliveryDoc.name,
            fields: encodeFields({
              targetKey,
              targetHandle,
              uid: targetUid,
              deviceId: targetDeviceId,
              platform: targetDeviceDoc.data.platform === "android" ? "android" : "web",
              isSenderSyncCopy: targetUid === ctx.uid,
              isRecoveryTarget: false,
              status: "pending",
              wrappedKey: { ...validWrappedKey },
              createdAt: new Date(ctx.nowMs),
              ackedAt: null,
              prunedReason: null,
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          currentDocument: { exists: false },
        },
      ];

      let deltaPending = 1;
      if (awaitingDoc.exists && awaitingDoc.data.status === "pending_key") {
        deltaPending = 0;
        writes.push({
          update: {
            name: awaitingDoc.name,
            fields: encodeFields({
              status: "key_granted",
              prunedReason: `granted_to_${targetHandle}`,
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          updateMask: { fieldPaths: ["status", "prunedReason", "updatedAt"] },
          ...(awaitingDoc.updateTime ? { currentDocument: { updateTime: awaitingDoc.updateTime } } : {}),
        });
      }

      writes.push({
        update: {
          name: mediaDoc.name,
          fields: encodeFields({
            pendingDeviceCount: Number(mediaDoc.data.pendingDeviceCount ?? 0) + deltaPending,
          }),
        },
        updateMask: { fieldPaths: ["pendingDeviceCount"] },
        ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
      });

      const res = await commitWrites(ctx.projectId, ctx.accessToken, writes, txId, ctx.fetchImpl);
      if (!res.ok) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        continue;
      }
      return jsonResponse({ ok: true, granted: true, targetHandle }, 200, ctx.corsHeaders);
    } catch (err) {
      await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
      if (attempt === 4) throw err;
    }
  }
  return jsonResponse({ error: "Conflict granting key." }, 409, ctx.corsHeaders);
}

async function handleDownloadUrl(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  limits: MediaLimits;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  const deviceId = typeof ctx.body.deviceId === "string" ? ctx.body.deviceId.trim() : "";
  if (
    !SAFE_ID_PATTERN.test(conversationId)
    || !SAFE_ID_PATTERN.test(mediaId)
    || !SAFE_ID_PATTERN.test(deviceId)
    || isReservedDeviceId(deviceId)
  ) {
    return jsonResponse({ error: "Invalid download request." }, 400, ctx.corsHeaders);
  }

  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const targetKey = makeTargetKey(ctx.uid, deviceId);
  const [eligible, conv, deviceDoc, mediaDoc, internalDoc, deliveryDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${deviceId}`, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}/mediaMessages/${mediaId}`, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `media_internal_state/${queueDocId}`, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}/mediaMessages/${mediaId}/deviceDeliveries/${targetKey}`, ctx.fetchImpl),
  ]);

  if (!eligible || !conv.exists || !conv.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
  }
  if (!deviceDoc.exists || deviceDoc.data.status !== "active") {
    return jsonResponse({ error: "Device registration is inactive or revoked." }, 403, ctx.corsHeaders);
  }
  if (!mediaDoc.exists || !internalDoc.exists) return jsonResponse({ error: "Media not found." }, 404, ctx.corsHeaders);

  const expiresIso = typeof mediaDoc.data.expiresAt === "string" ? mediaDoc.data.expiresAt : "";
  const expiresMs = expiresIso ? Date.parse(expiresIso) : 0;
  if (mediaDoc.data.status !== "available" || (expiresMs > 0 && ctx.nowMs >= expiresMs)) {
    return jsonResponse({ error: "Media is no longer available in temporary storage." }, 410, ctx.corsHeaders);
  }

  const deliveryStatus = typeof deliveryDoc.data.status === "string" ? deliveryDoc.data.status : "";
  if (!deliveryDoc.exists || deliveryDoc.data.uid !== ctx.uid || (deliveryStatus !== "pending" && deliveryStatus !== "acked")) {
    return jsonResponse({
      error: "Device is not authorized to download this media.",
      code: deliveryDoc.exists ? `delivery_${deliveryStatus || "unknown"}` : "delivery_not_enrolled",
    }, 403, ctx.corsHeaders);
  }

  const versionId = typeof internalDoc.data.b2VersionId === "string" ? internalDoc.data.b2VersionId.trim() : "";
  if (!versionId) {
    return jsonResponse({ error: "Verified B2 object version is missing; download refused." }, 409, ctx.corsHeaders);
  }

  const effectiveTtlSeconds = expiresMs > 0
    ? Math.max(1, Math.min(ctx.limits.presignDownloadTtlSeconds, Math.floor((expiresMs - ctx.nowMs) / 1000)))
    : ctx.limits.presignDownloadTtlSeconds;

  const objectKey = assertValidObjectKey(
    ctx.prefix,
    typeof internalDoc.data.b2ObjectKey === "string" ? internalDoc.data.b2ObjectKey : "",
  );
  const { url } = await ctx.b2.presignDownload({
    objectKey,
    versionId,
    expiresInSeconds: effectiveTtlSeconds,
  });

  return jsonResponse({
    ok: true,
    mediaId,
    downloadUrl: url,
    b2VersionId: versionId,
    b2ETag: internalDoc.data.b2ETag ?? null,
    expiresInSeconds: effectiveTtlSeconds,
    expiresAtIso: expiresMs > 0 ? new Date(expiresMs).toISOString() : null,
    encryptedSizeBytes: mediaDoc.data.encryptedSizeBytes,
    chunkSizeBytes: mediaDoc.data.chunkSizeBytes,
    ciphertextSha256: mediaDoc.data.ciphertextSha256,
    plaintextSha256: mediaDoc.data.plaintextSha256,
    mediaCategory: mediaDoc.data.mediaCategory ?? "document",
    mimeType: mediaDoc.data.mimeType ?? null,
    mediaMetadata: mediaDoc.data.mediaMetadata ?? null,
    encryptedMetadata: mediaDoc.data.encryptedMetadata ?? null,
    encryptionHeader: mediaDoc.data.encryptionHeader ?? null,
    wrappedKey: deliveryDoc.data.wrappedKey ?? null,
  }, 200, ctx.corsHeaders);
}

async function handleDeliveryAck(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  const deviceId = typeof ctx.body.deviceId === "string" ? ctx.body.deviceId.trim() : "";
  if (
    !SAFE_ID_PATTERN.test(conversationId)
    || !SAFE_ID_PATTERN.test(mediaId)
    || !SAFE_ID_PATTERN.test(deviceId)
    || isReservedDeviceId(deviceId)
  ) {
    return jsonResponse({ error: "Invalid delivery acknowledgement request." }, 400, ctx.corsHeaders);
  }

  const targetKey = makeTargetKey(ctx.uid, deviceId);
  const [eligible, conv, deviceDoc, deliveryDoc] = await Promise.all([
    verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs),
    getConversationMembers(ctx.projectId, ctx.accessToken, conversationId, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `users/${ctx.uid}/devices/${deviceId}`, ctx.fetchImpl),
    getFirestoreDocument(ctx.projectId, ctx.accessToken, `conversations/${conversationId}/mediaMessages/${mediaId}/deviceDeliveries/${targetKey}`, ctx.fetchImpl),
  ]);
  if (!eligible || !conv.exists || !conv.memberIds.includes(ctx.uid)) {
    return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
  }
  if (!deviceDoc.exists || deviceDoc.data.status !== "active") {
    return jsonResponse({ error: "Device registration is inactive or revoked." }, 403, ctx.corsHeaders);
  }
  if (!deliveryDoc.exists) {
    return jsonResponse({ error: "Delivery record not found for this device." }, 404, ctx.corsHeaders);
  }
  if (deliveryDoc.data.uid !== ctx.uid) {
    return jsonResponse({ error: "Forbidden." }, 403, ctx.corsHeaders);
  }
  if (deliveryDoc.data.status !== "pending") {
    return jsonResponse({
      ok: true,
      idempotent: true,
      status: deliveryDoc.data.status,
      triggeredPurge: false,
      purged: false,
    }, 200, ctx.corsHeaders);
  }

  const outcome = await transitionDeliveryAndMaybePurge({
    projectId: ctx.projectId,
    accessToken: ctx.accessToken,
    b2: ctx.b2,
    prefix: ctx.prefix,
    conversationId,
    mediaId,
    targetKey,
    nextDeliveryStatus: "acked",
    prunedReason: null,
    requireActorCheck: { uid: ctx.uid, deviceId },
    nowMs: ctx.nowMs,
    fetchImpl: ctx.fetchImpl,
  });

  if (outcome.forbidden) {
    return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
  }
  if (outcome.conflict) {
    return jsonResponse({ error: "Conflict acknowledging delivery; please retry." }, 409, ctx.corsHeaders);
  }

  return jsonResponse({
    ok: true,
    idempotent: !outcome.transitioned,
    triggeredPurge: false,
    purged: false,
  }, 200, ctx.corsHeaders);
}

async function handleSenderDelete(ctx: {
  body: Record<string, unknown>;
  uid: string;
  projectId: string;
  accessToken: string;
  b2: B2StorageClient;
  prefix: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const conversationId = typeof ctx.body.conversationId === "string" ? ctx.body.conversationId.trim() : "";
  const mediaId = typeof ctx.body.mediaId === "string" ? ctx.body.mediaId.trim() : "";
  if (!SAFE_ID_PATTERN.test(conversationId) || !SAFE_ID_PATTERN.test(mediaId)) {
    return jsonResponse({ error: "Invalid delete request." }, 400, ctx.corsHeaders);
  }

  const queueDocId = makeQueueDocId(conversationId, mediaId);
  const mediaPath = `conversations/${conversationId}/mediaMessages/${mediaId}`;
  const internalPath = `media_internal_state/${queueDocId}`;
  const convPath = `conversations/${conversationId}`;
  const purgePath = `media_purge_jobs/${queueDocId}`;
  let objectKeyToPurge = "";
  let uploadIdToAbort: string | null = null;
  let purgeJobToken = "";
  let committed = false;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const txId = await beginFirestoreTransaction(ctx.projectId, ctx.accessToken, ctx.fetchImpl);
    try {
      const [eligible, mediaDoc, internalDoc, convDoc, purgeDoc] = await Promise.all([
        verifyUserEligible(ctx.projectId, ctx.accessToken, ctx.uid, ctx.fetchImpl, ctx.nowMs, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, mediaPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, internalPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, convPath, ctx.fetchImpl, txId),
        getFirestoreDocument(ctx.projectId, ctx.accessToken, purgePath, ctx.fetchImpl, txId),
      ]);
      const members = Array.isArray(convDoc.data.memberIds) ? (convDoc.data.memberIds as unknown[]) : [];
      if (!eligible || !convDoc.exists || !members.includes(ctx.uid)) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Not authorized." }, 403, ctx.corsHeaders);
      }
      if (!mediaDoc.exists) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Media not found." }, 404, ctx.corsHeaders);
      }
      if (mediaDoc.data.senderId !== ctx.uid) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Only the sender can delete this media." }, 403, ctx.corsHeaders);
      }

      if (mediaDoc.data.status === "deleted_by_sender" || mediaDoc.data.status === "purged" || mediaDoc.data.status === "expired" || mediaDoc.data.status === "aborted") {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ ok: true, idempotent: true, status: mediaDoc.data.status }, 200, ctx.corsHeaders);
      }

      if (mediaDoc.data.status === "purging" || purgeDoc.exists) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({
          error: "Media deletion is already in progress.",
          code: "already_purging",
        }, 409, ctx.corsHeaders);
      }

      const objectKey = typeof internalDoc.data.b2ObjectKey === "string"
        ? internalDoc.data.b2ObjectKey
        : typeof mediaDoc.data.b2ObjectKey === "string"
          ? mediaDoc.data.b2ObjectKey
          : "";
      if (!objectKey) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        return jsonResponse({ error: "Storage reference missing; cannot purge." }, 409, ctx.corsHeaders);
      }

      objectKeyToPurge = objectKey;
      uploadIdToAbort = typeof internalDoc.data.b2UploadId === "string"
        ? internalDoc.data.b2UploadId
        : typeof mediaDoc.data.b2UploadId === "string"
          ? mediaDoc.data.b2UploadId
          : null;
      purgeJobToken = createPurgeJobToken();

      const writes: Array<Record<string, unknown>> = [
        {
          update: {
            name: mediaDoc.name,
            fields: encodeFields({
              status: "purging",
              purgeReason: "deleted_by_sender",
              purgeJobToken,
            }),
          },
          updateMask: { fieldPaths: ["status", "purgeReason", "purgeJobToken"] },
          ...(mediaDoc.updateTime ? { currentDocument: { updateTime: mediaDoc.updateTime } } : {}),
        },
        {
          update: {
            name: docResourceName(ctx.projectId, purgePath),
            fields: encodeFields({
              mediaId,
              conversationId,
              b2ObjectKey: objectKey,
              reason: "deleted_by_sender",
              uploadId: uploadIdToAbort,
              purgeJobToken,
              attempts: 0,
              nextRetryAt: new Date(ctx.nowMs),
              createdAt: new Date(ctx.nowMs),
              updatedAt: new Date(ctx.nowMs),
            }),
          },
          currentDocument: { exists: false },
        },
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

      const lastMedia = convDoc.data.lastMedia as Record<string, unknown> | undefined;
      if (lastMedia && lastMedia.mediaId === mediaId) {
        writes.push({
          update: {
            name: convDoc.name,
            fields: encodeFields({
              updatedAt: new Date(ctx.nowMs),
              lastMedia: {
                mediaId,
                mediaCategory: "deleted",
                senderId: ctx.uid,
                deleted: true,
                createdAt: new Date(ctx.nowMs),
              },
            }),
          },
          updateMask: { fieldPaths: ["updatedAt", "lastMedia"] },
          ...(convDoc.updateTime ? { currentDocument: { updateTime: convDoc.updateTime } } : {}),
        });
      }

      const res = await commitWrites(ctx.projectId, ctx.accessToken, writes, txId, ctx.fetchImpl);
      if (!res.ok) {
        await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
        continue;
      }
      committed = true;
      break;
    } catch (err) {
      await rollbackFirestoreTransaction(ctx.projectId, ctx.accessToken, txId, ctx.fetchImpl);
      if (attempt === 4) throw err;
    }
  }

  // Never fall through to B2 deletion when the Firestore state transition failed after retries.
  if (!committed) {
    return jsonResponse({ error: "Conflict deleting media; please retry." }, 409, ctx.corsHeaders);
  }

  const purgeRes = await executeB2PurgeJob({
    projectId: ctx.projectId,
    accessToken: ctx.accessToken,
    b2: ctx.b2,
    prefix: ctx.prefix,
    mediaId,
    conversationId,
    objectKey: objectKeyToPurge,
    finalStatus: "deleted_by_sender",
    uploadId: uploadIdToAbort,
    purgeJobToken,
    attempts: 0,
    nowMs: ctx.nowMs,
    fetchImpl: ctx.fetchImpl,
  });

  return jsonResponse({ ok: true, purged: purgeRes.purged }, 200, ctx.corsHeaders);
}
