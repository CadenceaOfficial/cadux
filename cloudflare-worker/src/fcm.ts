import { deleteFirestoreDocumentsBatch } from "./firestoreRest";
import type {
  FirestoreCallDocument,
  FirestoreCallerProfile,
  FirestoreNotificationTokenRecord,
  OutboundFcmV1Message,
} from "./types";

const FCM_API_BASE = "https://fcm.googleapis.com/v1";

export function safeCollapseKey(prefix: string, id: string): string {
  return `${prefix}_${id}`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
}

export function buildIncomingCallMessages(
  call: FirestoreCallDocument,
  expiresAtMs: number,
  callerProfile: FirestoreCallerProfile,
  recipientTokens: FirestoreNotificationTokenRecord[],
  callerTokens: FirestoreNotificationTokenRecord[],
  nowMs = Date.now(),
): OutboundFcmV1Message[] {
  const callerTokenSet = new Set(callerTokens.map((item) => item.token));
  const seenTokens = new Set<string>();
  const callLabel = call.callType === "video" ? "Incoming video call" : "Incoming voice call";

  const dataPayload: Record<string, string> = {
    type: "incoming_call",
    callId: call.callId,
    conversationId: call.conversationId,
    callerId: call.callerId,
    calleeId: call.calleeId,
    callerName: callerProfile.callerName,
    callerAvatarEmoji: callerProfile.callerAvatarEmoji,
    callerAvatarUrl: callerProfile.callerAvatarUrl,
    callType: call.callType,
    createdAtMs: String(call.createdAtMs),
    expiresAtMs: String(expiresAtMs),
  };

  const outbound: OutboundFcmV1Message[] = [];
  for (const record of recipientTokens) {
    if (!record.token || callerTokenSet.has(record.token) || seenTokens.has(record.token)) {
      continue;
    }
    seenTokens.add(record.token);

    if (record.platform === "android") {
      outbound.push({
        tokenDocName: record.docName,
        tokenDocId: record.docId,
        payload: {
          message: {
            token: record.token,
            data: dataPayload,
            android: {
              priority: "HIGH",
              ttl: `${Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000))}s`,
            },
          },
        },
      });
    } else {
      outbound.push({
        tokenDocName: record.docName,
        tokenDocId: record.docId,
        payload: {
          message: {
            token: record.token,
            notification: {
              title: callerProfile.callerName,
              body: callLabel,
            },
            data: dataPayload,
            webpush: {
              headers: {
                TTL: "40",
                Urgency: "high",
              },
              fcm_options: {
                link: `/app/chat/${encodeURIComponent(call.conversationId)}?callId=${encodeURIComponent(call.callId)}`,
              },
            },
          },
        },
      });
    }
  }
  return outbound;
}

export function buildCallStateMessages(
  call: FirestoreCallDocument,
  recipientTokens: FirestoreNotificationTokenRecord[],
  callerTokens: FirestoreNotificationTokenRecord[],
): OutboundFcmV1Message[] {
  const callerTokenSet = new Set(callerTokens.map((item) => item.token));
  const seenTokens = new Set<string>();
  const outbound: OutboundFcmV1Message[] = [];

  for (const record of recipientTokens) {
    if (record.platform !== "android" || !record.token) {
      continue;
    }
    if (callerTokenSet.has(record.token) || seenTokens.has(record.token)) {
      continue;
    }
    seenTokens.add(record.token);
    outbound.push({
      tokenDocName: record.docName,
      tokenDocId: record.docId,
      payload: {
        message: {
          token: record.token,
          data: {
            type: "call_state",
            callId: call.callId,
            calleeId: call.calleeId,
            status: call.status,
          },
          android: {
            priority: "HIGH",
            ttl: "30s",
            collapse_key: safeCollapseKey("call_state", call.callId),
          },
        },
      },
    });
  }
  return outbound;
}

export function isInvalidFcmTokenError(httpStatus: number, rawErrorBody: string): boolean {
  if (httpStatus === 404) {
    return true;
  }
  if (!rawErrorBody) {
    return false;
  }
  try {
    const parsed = JSON.parse(rawErrorBody) as {
      error?: {
        status?: string;
        message?: string;
        details?: Array<{
          errorCode?: string;
          fieldViolations?: Array<{ field?: string }>;
        }>;
      };
    };
    const err = parsed?.error;
    if (!err) return false;
    if (err.status === "NOT_FOUND") return true;
    const details = Array.isArray(err.details) ? err.details : [];
    for (const detail of details) {
      if (detail.errorCode === "UNREGISTERED" || detail.errorCode === "SENDER_ID_MISMATCH") {
        return true;
      }
      if (
        Array.isArray(detail.fieldViolations)
        && detail.fieldViolations.some((v) => v.field === "message.token")
      ) {
        return true;
      }
    }
    if (
      httpStatus === 400
      && err.status === "INVALID_ARGUMENT"
      && typeof err.message === "string"
      && /registration token|not a valid FCM/i.test(err.message)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function dispatchFcmMessagesWithCleanup(
  projectId: string,
  accessToken: string,
  messages: OutboundFcmV1Message[],
  operation: string,
  callId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ targeted: number; sent: number; failed: number; cleaned: number }> {
  if (messages.length === 0) {
    return { targeted: 0, sent: 0, failed: 0, cleaned: 0 };
  }

  const endpoint = `${FCM_API_BASE}/projects/${encodeURIComponent(projectId)}/messages:send`;
  const invalidTokenDocNames: string[] = [];
  let sent = 0;
  let failed = 0;

  const outcomes = await Promise.allSettled(
    messages.map(async (item) => {
      const startedAt = Date.now();
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        let response: Response;
        try {
          console.log(JSON.stringify({
            message: "call_delivery_stage",
            stage: "fcm_send_started",
            operation,
            callId,
            wallMs: Date.now(),
            attempt,
            tokenDocId: item.tokenDocId,
          }));
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify(item.payload),
          });
        } catch (error) {
          if (attempt === 1) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            continue;
          }
          throw error;
        }
        if (response.ok) {
          let messageName = "";
          try {
            const ack = await response.json() as { name?: unknown };
            if (typeof ack.name === "string") messageName = ack.name;
          } catch {
            // A 2xx response still means FCM accepted the message; retain timing if its body is absent.
          }
          return { ok: true as const, item, messageName, durationMs: Date.now() - startedAt };
        }
        const errText = await response.text().catch(() => "");
        if (attempt === 1 && (response.status === 429 || response.status >= 500)) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        return { ok: false as const, status: response.status, errText, item };
      }
      throw new Error("fcm_send_attempts_exhausted");
    }),
  );

  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      failed += 1;
      console.warn(JSON.stringify({ message: "fcm_send_transport_failed", operation, callId }));
      continue;
    }
    if (outcome.value.ok) {
      sent += 1;
      console.log(JSON.stringify({
        message: "call_delivery_stage",
        stage: "fcm_accepted",
        operation,
        callId,
        wallMs: Date.now(),
        fcmMessageId: outcome.value.messageName,
        fcmRequestDurationMs: outcome.value.durationMs,
        tokenDocId: outcome.value.item.tokenDocId,
      }));
    } else {
      failed += 1;
      const { status, errText, item } = outcome.value;
      if (isInvalidFcmTokenError(status, errText)) {
        invalidTokenDocNames.push(item.tokenDocName);
      } else {
        console.warn(
          JSON.stringify({
            message: "fcm_send_failed",
            operation,
            callId,
            tokenDocId: item.tokenDocId,
            httpStatus: status,
          }),
        );
      }
    }
  }

  let cleaned = 0;
  if (invalidTokenDocNames.length > 0) {
    try {
      cleaned = await deleteFirestoreDocumentsBatch(projectId, accessToken, invalidTokenDocNames, fetchImpl);
    } catch (cleanupErr) {
      console.warn(
        JSON.stringify({
          message: "fcm_token_cleanup_failed",
          operation,
          callId,
          error: cleanupErr instanceof Error ? cleanupErr.message : "unknown",
        }),
      );
    }
  }

  return {
    targeted: messages.length,
    sent,
    failed,
    cleaned,
  };
}
