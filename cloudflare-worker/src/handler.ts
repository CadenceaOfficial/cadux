import { parseServiceAccountConfig, verifyFirebaseIdToken } from "./crypto";
import {
  buildCallStateMessages,
  buildIncomingCallMessages,
  dispatchFcmMessagesWithCleanup,
} from "./fcm";
import {
  acquireFirestoreIdempotencyLock,
  getCallerProfileSummary,
  getFirestoreDocument,
  listUserNotificationTokens,
  parseCallDocument,
  releaseFirestoreIdempotencyLock,
} from "./firestoreRest";
import { getGoogleAccessToken } from "./googleAuth";
import type { WorkerDependencies, WorkerRuntimeEnv } from "./types";

const CALL_ID_PATTERN = /^[A-Za-z0-9_-]{8,96}$/;
const CALL_RING_TTL_MS = 45_000;
const MAX_JSON_BODY_BYTES = 8192;
const TERMINAL_OR_ANSWERED_STATUSES = new Set([
  "accepted",
  "rejected",
  "cancelled",
  "missed",
  "ended",
  "failed",
]);

function parseAllowedOrigins(raw: string | undefined): Set<string> {
  const defaults = [
    "https://cadenceaofficial.github.io",
    "https://cadux-22a5d.web.app",
    "https://cadux-22a5d.firebaseapp.com",
    "http://localhost",
    "https://localhost",
    "http://127.0.0.1",
    "capacitor://localhost",
  ];
  const entries = raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : defaults;
  return new Set(entries);
}

function resolveCorsHeaders(request: Request, allowedOrigins: Set<string>): Record<string, string> {
  const origin = request.headers.get("Origin")?.trim() ?? "";
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
  if (origin && isOriginAllowed(origin, allowedOrigins)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function isOriginAllowed(origin: string, allowedOrigins: Set<string>): boolean {
  if (allowedOrigins.has(origin)) return true;
  try {
    const url = new URL(origin);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      return url.protocol === "http:" || url.protocol === "https:";
    }
  } catch {
    return false;
  }
  return false;
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  corsHeaders: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: corsHeaders,
  });
}

async function readBoundedJson(request: Request): Promise<Record<string, unknown>> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const length = Number(contentLengthHeader);
    if (Number.isFinite(length) && length > MAX_JSON_BODY_BYTES) {
      throw new Error("payload_too_large");
    }
  }
  if (!request.body) {
    throw new Error("empty_body");
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_JSON_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error("payload_too_large");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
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

function extractBearerToken(request: Request): string {
  const authHeader = request.headers.get("Authorization")?.trim() ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return "";
  }
  return authHeader.slice("Bearer ".length).trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function handlePushWorkerRequest(
  request: Request,
  env: WorkerRuntimeEnv,
  deps?: WorkerDependencies,
): Promise<Response> {
  const requestStartedAt = Date.now();
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const url = new URL(request.url);
  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const corsHeaders = resolveCorsHeaders(request, allowedOrigins);

  const origin = request.headers.get("Origin")?.trim() ?? "";
  if (origin && !isOriginAllowed(origin, allowedOrigins)) {
    return jsonResponse({ error: "Origin not permitted." }, 403, corsHeaders);
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method === "GET" && url.pathname === "/health") {
    let configured = false;
    try {
      parseServiceAccountConfig(env);
      configured = true;
    } catch {
      configured = false;
    }
    return jsonResponse(
      {
        ok: true,
        service: "cadux-push-worker",
        projectId: env.FIREBASE_PROJECT_ID,
        configured,
      },
      200,
      corsHeaders,
    );
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405, corsHeaders);
  }

  if (url.pathname !== "/api/calls/incoming" && url.pathname !== "/api/calls/status") {
    return jsonResponse({ error: "Not found." }, 404, corsHeaders);
  }

  // The body is capped at 8 KiB and parsed before auth only to correlate timings;
  // no fields are acted on until the Firebase identity has been verified.
  let requestBody: Record<string, unknown>;
  try {
    requestBody = await readBoundedJson(request);
  } catch (bodyErr) {
    const code = bodyErr instanceof Error && bodyErr.message === "payload_too_large" ? 413 : 400;
    return jsonResponse({ error: "Invalid request payload." }, code, corsHeaders);
  }
  const callId = typeof requestBody.callId === "string" ? requestBody.callId.trim() : "";
  if (!CALL_ID_PATTERN.test(callId)) {
    return jsonResponse({ error: "Invalid call identifier." }, 400, corsHeaders);
  }
  console.log(JSON.stringify({ message: "call_delivery_stage", stage: "worker_request_received", callId, wallMs: Date.now() }));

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
      nowMs: nowMs(),
    });
  } catch (authError) {
    console.warn(
      JSON.stringify({
        message: "auth_token_rejected",
        path: url.pathname,
        reason: authError instanceof Error ? authError.message : "unknown",
      }),
    );
    return jsonResponse({ error: "Invalid or expired Firebase ID token." }, 401, corsHeaders);
  }
  console.log(JSON.stringify({ message: "call_delivery_stage", stage: "worker_authenticated", callId, wallMs: Date.now(), durationMs: Date.now() - requestStartedAt }));

  let serviceAccount;
  try {
    serviceAccount = parseServiceAccountConfig(env);
  } catch (configError) {
    console.error(
      JSON.stringify({
        message: "worker_service_account_unconfigured",
        reason: configError instanceof Error ? configError.message : "unknown",
      }),
    );
    return jsonResponse({ error: "Push worker credentials are not configured yet." }, 503, corsHeaders);
  }

  let accessToken: string;
  const credentialsStartedAt = Date.now();
  try {
    accessToken = await getGoogleAccessToken(serviceAccount, { fetchImpl, nowMs: nowMs() });
  } catch (oauthErr) {
    console.error(
      JSON.stringify({
        message: "oauth_access_token_failed",
        error: oauthErr instanceof Error ? oauthErr.message : "unknown",
      }),
    );
    return jsonResponse({ error: "Failed to authenticate backend service." }, 502, corsHeaders);
  }
  console.log(JSON.stringify({
    message: "call_delivery_stage",
    stage: "worker_credentials_ready",
    callId,
    wallMs: Date.now(),
    durationMs: Date.now() - credentialsStartedAt,
    sinceRequestMs: Date.now() - requestStartedAt,
  }));

  try {
    if (url.pathname === "/api/calls/incoming") {
      return await handleIncomingCallRequest({
        projectId,
        accessToken,
        callId,
        authenticatedUid: verifiedUser.uid,
        nowMs: nowMs(),
        fetchImpl,
        corsHeaders,
      });
    }

    return await handleCallStatusRequest({
      projectId,
      accessToken,
      callId,
      authenticatedUid: verifiedUser.uid,
      nowMs: nowMs(),
      fetchImpl,
      corsHeaders,
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "worker_request_failed",
        path: url.pathname,
        callId,
        error: err instanceof Error ? err.message : "unknown",
      }),
    );
    return jsonResponse({ error: "Push dispatch failed." }, 502, corsHeaders);
  }
}

async function handleIncomingCallRequest(params: {
  projectId: string;
  accessToken: string;
  callId: string;
  authenticatedUid: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const stageStartedAt = Date.now();
  const { projectId, accessToken, callId, authenticatedUid, nowMs, fetchImpl, corsHeaders } = params;

  const rawCallDoc = await getFirestoreDocument(projectId, accessToken, `calls/${callId}`, fetchImpl);
  const call = parseCallDocument(callId, rawCallDoc);
  console.log(JSON.stringify({
    message: "call_delivery_stage",
    stage: "worker_call_read",
    callId,
    wallMs: Date.now(),
    durationMs: Date.now() - stageStartedAt,
    callCreatedAtWallMs: call?.createdAtMs ?? null,
    callRecordAgeMs: call ? Math.max(0, Date.now() - call.createdAtMs) : null,
  }));
  if (!call) {
    return jsonResponse({ error: "Call not found." }, 404, corsHeaders);
  }

  if (
    call.callerId !== authenticatedUid
    || !call.calleeId
    || call.calleeId === call.callerId
    || !call.participantIds.includes(call.callerId)
    || !call.participantIds.includes(call.calleeId)
    || !call.conversationId
  ) {
    return jsonResponse({ error: "Not authorized to dispatch push for this call." }, 403, corsHeaders);
  }

  if (call.status !== "ringing") {
    return jsonResponse({ ok: true, skipped: "not-ringing", status: call.status }, 200, corsHeaders);
  }

  const expiresAtMs = call.createdAtMs + CALL_RING_TTL_MS;
  if (nowMs >= expiresAtMs) {
    return jsonResponse({ ok: true, skipped: "expired" }, 200, corsHeaders);
  }

  const [callerProfile, settingsDoc, memberStateDoc, calleeTokens, callerTokens] = await Promise.all([
    getCallerProfileSummary(projectId, accessToken, call.callerId, fetchImpl),
    getFirestoreDocument(projectId, accessToken, `user_settings/${call.calleeId}`, fetchImpl),
    getFirestoreDocument(projectId, accessToken, `conversations/${call.conversationId}/memberState/${call.calleeId}`, fetchImpl),
    listUserNotificationTokens(projectId, accessToken, call.calleeId, 20, fetchImpl),
    listUserNotificationTokens(projectId, accessToken, call.callerId, 20, fetchImpl),
  ]);
  console.log(JSON.stringify({ message: "call_delivery_stage", stage: "worker_dispatch_data_ready", callId, wallMs: Date.now(), durationMs: Date.now() - stageStartedAt, targetTokenCount: calleeTokens.length }));

  if (settingsDoc.data.notificationsEnabled === false || memberStateDoc.data.muted === true) {
    return jsonResponse({ ok: true, skipped: "muted" }, 200, corsHeaders);
  }

  const outbound = buildIncomingCallMessages(call, expiresAtMs, callerProfile, calleeTokens, callerTokens, nowMs);
  if (outbound.length === 0) {
    return jsonResponse({ ok: true, targeted: 0, sent: 0, skipped: "no-tokens" }, 200, corsHeaders);
  }

  const lock = await acquireFirestoreIdempotencyLock(
    projectId,
    accessToken,
    `incoming_${callId}`,
    { kind: "incoming_call", callId },
    nowMs,
    fetchImpl,
  );
  if (!lock.acquired) {
    return jsonResponse({ ok: true, deduplicated: true, targeted: 0, sent: 0 }, 200, corsHeaders);
  }

  const result = await dispatchFcmMessagesWithCleanup(
    projectId,
    accessToken,
    outbound,
    "incoming_call",
    callId,
    fetchImpl,
  );

  // An acquired lock must not turn a transient FCM outage into a permanent
  // missed call. Invalid tokens are already removed; retry only unresolved
  // failures. Android callId deduplication makes an ack-loss retry safe.
  const unresolvedFailures = Math.max(0, result.failed - result.cleaned);
  if (unresolvedFailures > 0) {
    try {
      await releaseFirestoreIdempotencyLock(projectId, accessToken, `incoming_${callId}`, fetchImpl);
    } catch (releaseErr) {
      console.error(JSON.stringify({
        message: "call_delivery_lock_release_failed",
        callId,
        error: releaseErr instanceof Error ? releaseErr.message : "unknown",
      }));
    }
  }

  console.log(
    JSON.stringify({
      message: "incoming_call_push_processed",
      callId,
      callType: call.callType,
      targeted: result.targeted,
      sent: result.sent,
      failed: result.failed,
      cleaned: result.cleaned,
      unresolvedFailures,
    }),
  );

  return jsonResponse(
    { ok: unresolvedFailures === 0, callId, ...result },
    unresolvedFailures === 0 ? 200 : 502,
    corsHeaders,
  );
}

async function handleCallStatusRequest(params: {
  projectId: string;
  accessToken: string;
  callId: string;
  authenticatedUid: string;
  nowMs: number;
  fetchImpl: typeof fetch;
  corsHeaders: Record<string, string>;
}): Promise<Response> {
  const { projectId, accessToken, callId, authenticatedUid, nowMs, fetchImpl, corsHeaders } = params;

  let rawCallDoc = await getFirestoreDocument(projectId, accessToken, `calls/${callId}`, fetchImpl);
  let call = parseCallDocument(callId, rawCallDoc);
  if (call && call.status === "ringing") {
    await sleep(250);
    rawCallDoc = await getFirestoreDocument(projectId, accessToken, `calls/${callId}`, fetchImpl);
    call = parseCallDocument(callId, rawCallDoc);
  }

  if (!call) {
    return jsonResponse({ error: "Call not found." }, 404, corsHeaders);
  }

  if (
    (authenticatedUid !== call.callerId && authenticatedUid !== call.calleeId)
    || !call.participantIds.includes(authenticatedUid)
    || !call.calleeId
  ) {
    return jsonResponse({ error: "Not authorized to synchronize call state." }, 403, corsHeaders);
  }

  if (call.status === "ringing" || !TERMINAL_OR_ANSWERED_STATUSES.has(call.status)) {
    return jsonResponse({ ok: true, skipped: "still-ringing", status: call.status }, 200, corsHeaders);
  }

  const [calleeTokens, callerTokens] = await Promise.all([
    listUserNotificationTokens(projectId, accessToken, call.calleeId, 20, fetchImpl),
    call.callerId
      ? listUserNotificationTokens(projectId, accessToken, call.callerId, 20, fetchImpl)
      : Promise.resolve([]),
  ]);

  const outbound = buildCallStateMessages(call, calleeTokens, callerTokens);
  if (outbound.length === 0) {
    return jsonResponse({ ok: true, targeted: 0, sent: 0, skipped: "no-android-tokens" }, 200, corsHeaders);
  }

  const lock = await acquireFirestoreIdempotencyLock(
    projectId,
    accessToken,
    `status_${callId}_${call.status}`,
    { kind: "call_state", callId, status: call.status },
    nowMs,
    fetchImpl,
  );
  if (!lock.acquired) {
    return jsonResponse({ ok: true, deduplicated: true, targeted: 0, sent: 0 }, 200, corsHeaders);
  }

  const result = await dispatchFcmMessagesWithCleanup(
    projectId,
    accessToken,
    outbound,
    "call_state",
    callId,
    fetchImpl,
  );

  console.log(
    JSON.stringify({
      message: "call_state_push_processed",
      callId,
      status: call.status,
      targeted: result.targeted,
      sent: result.sent,
      failed: result.failed,
      cleaned: result.cleaned,
    }),
  );

  return jsonResponse({ ok: true, callId, status: call.status, ...result }, 200, corsHeaders);
}
