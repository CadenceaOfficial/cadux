import { createHash, createHmac } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { initializeApp } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { onDocumentCreated, onDocumentUpdated, onDocumentWritten } from "firebase-functions/v2/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";

initializeApp();

const REGION = "us-central1";
const SYSTEM_NOTICE = "This account has been deleted.";
const DELETED_SENDER_ID = "deleted-account";
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_@]{1,18}[a-z0-9]$/;
const DEFAULT_STUN_URLS = ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"];
const CALL_RING_TTL_MS = 45_000;

function safeCollapseKey(prefix: string, id: string): string {
  return `${prefix}_${id}`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
}

interface OutboundFcmMessage {
  token: string;
  tokenRef: DocumentReference;
  notification?: { title: string; body: string };
  data: Record<string, string>;
  android?: Record<string, unknown>;
  webpush?: Record<string, unknown>;
}

async function dispatchFcmWithTokenCleanup(messages: OutboundFcmMessage[], operation: string): Promise<void> {
  if (messages.length === 0) return;
  const db = getFirestore();
  const invalidTokenRefs: DocumentReference[] = [];
  try {
    const response = await getMessaging().sendEach(
      messages.map(({ token, notification, data, android, webpush }) => ({
        token,
        ...(notification ? { notification } : {}),
        data,
        ...(android ? { android } : {}),
        ...(webpush ? { webpush } : {}),
      })),
    );
    response.responses.forEach((result, index) => {
      const code = result.error?.code ?? "";
      if (
        !result.success
        && (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token")
      ) {
        invalidTokenRefs.push(messages[index].tokenRef);
      }
    });
    if (invalidTokenRefs.length > 0) {
      const cleanupBatch = db.batch();
      invalidTokenRefs.forEach((ref) => cleanupBatch.delete(ref));
      await cleanupBatch.commit();
    }
  } catch (error) {
    console.warn("Push dispatch skipped", {
      operation,
      errorCode: typeof error === "object" && error !== null && "code" in error ? error.code : "unknown",
    });
  }
}

export const getCaduxTurnCredentials = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to request call network configuration.");
  const stunRaw = process.env.CADUX_STUN_URLS?.trim();
  const stunUrls = stunRaw
    ? stunRaw.split(",").map((item) => item.trim()).filter((item) => /^stuns?:[^\s]+$/i.test(item))
    : DEFAULT_STUN_URLS;
  const stunServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = (
    stunUrls.length > 0 ? stunUrls : DEFAULT_STUN_URLS
  ).map((urls) => ({ urls }));

  const cfTokenId = process.env.CLOUDFLARE_TURN_TOKEN_ID?.trim();
  const cfApiToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (cfTokenId && cfApiToken) {
    try {
      const ttl = 3600;
      const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfTokenId)}/credentials/generate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfApiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl }),
      });
      if (response.ok) {
        const body = (await response.json()) as { iceServers?: Array<{ urls?: string | string[]; username?: string; credential?: string }> };
        if (Array.isArray(body.iceServers) && body.iceServers.length > 0) {
          return {
            iceServers: [...stunServers, ...body.iceServers],
            turnConfigured: true,
            expiresInSeconds: ttl,
          };
        }
      }
    } catch (error) {
      console.warn("TURN credential fetch failed", {
        operation: "turn-cloudflare",
        errorCode: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  const sharedSecret = process.env.TURN_SHARED_SECRET?.trim();
  const turnUrlsRaw = process.env.TURN_URLS?.trim();
  if (sharedSecret && turnUrlsRaw) {
    const turnUrls = turnUrlsRaw.split(",").map((item) => item.trim()).filter((item) => /^turns?:[^\s]+$/i.test(item));
    if (turnUrls.length > 0) {
      const ttl = 3600;
      const expiry = Math.floor(Date.now() / 1000) + ttl;
      const username = `${expiry}:${request.auth.uid}`;
      const credential = createHmac("sha1", sharedSecret).update(username).digest("base64");
      return {
        iceServers: [
          ...stunServers,
          ...turnUrls.map((urls) => ({ urls, username, credential })),
        ],
        turnConfigured: true,
        expiresInSeconds: ttl,
      };
    }
  }

  return {
    iceServers: stunServers,
    turnConfigured: false,
    expiresInSeconds: 0,
  };
});

function messageIdForDeletedAccount(uid: string): string {
  return `account_deleted_${createHash("sha256").update(uid).digest("hex").slice(0, 32)}`;
}

export const getCaduxAccountDeletionStatus = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to check the account deletion status.");
  const job = await getFirestore().collection("account_deletion_jobs").doc(request.auth.uid).get();
  const status = job.data()?.status;
  return {
    pending: job.exists && typeof status === "string" && status !== "completed",
    status: job.exists && typeof status === "string" ? status : null,
  };
});

async function removeConversationMembership(uid: string, jobRef: DocumentReference): Promise<number> {
  const db = getFirestore();
  const noticeId = messageIdForDeletedAccount(uid);
  let total = 0;

  // Removing the UID from each member array makes this loop resumable: after a
  // crash, a retry only sees conversations that have not yet been processed.
  while (true) {
    const page = await db.collection("conversations").where("memberIds", "array-contains", uid).limit(50).get();
    if (page.empty) break;
    let processedInPage = 0;

    for (const conversationSnapshot of page.docs) {
      const conversationRef = conversationSnapshot.ref;
      const noticeRef = conversationRef.collection("messages").doc(noticeId);
      // Anonymize sender references before removing membership. If a later
      // step fails, the still-membered conversation is found and retried.
      while (true) {
        const authoredMessages = await conversationRef.collection("messages").where("senderId", "==", uid).limit(400).get();
        if (authoredMessages.empty) break;
        const messageBatch = db.batch();
        authoredMessages.docs.forEach((message) => messageBatch.update(message.ref, { senderId: DELETED_SENDER_ID }));
        await messageBatch.commit();
      }
      const changed = await db.runTransaction(async (transaction) => {
        const [freshConversation, existingNotice] = await Promise.all([
          transaction.get(conversationRef),
          transaction.get(noticeRef),
        ]);
        if (!freshConversation.exists) return false;
        const conversation = freshConversation.data() ?? {};
        const memberIds = Array.isArray(conversation.memberIds) ? conversation.memberIds as string[] : [];
        if (!memberIds.includes(uid)) return false;

        const remainingMembers = memberIds.filter((memberId) => memberId !== uid);
        const previousDeletedCount = Number.isSafeInteger(conversation.deletedParticipantCount)
          ? Number(conversation.deletedParticipantCount)
          : 0;
        const nextCreator = conversation.createdBy === uid
          ? (remainingMembers[0] ?? DELETED_SENDER_ID)
          : conversation.createdBy;
        if (!existingNotice.exists) {
          transaction.create(noticeRef, {
            senderId: "system",
            kind: "system",
            text: SYSTEM_NOTICE,
            createdAt: FieldValue.serverTimestamp(),
            neverExpires: true,
            expiresAt: null,
          });
        }
        transaction.update(conversationRef, {
          memberIds: remainingMembers,
          deletedParticipantCount: previousDeletedCount + 1,
          createdBy: nextCreator,
          lastMessageText: SYSTEM_NOTICE,
          lastMessageId: noticeId,
          lastMessageSenderId: "system",
          lastMessageAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return true;
      });
      if (changed) processedInPage += 1;
    }

    total += processedInPage;
    await jobRef.update({
      processedConversationCount: FieldValue.increment(processedInPage),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  return total;
}

async function deleteUserPolicyRecords(uid: string): Promise<void> {
  const db = getFirestore();
  while (true) {
    const page = await db.collection("user_policy_acceptances").where("userId", "==", uid).limit(400).get();
    if (page.empty) return;
    const batch = db.batch();
    page.docs.forEach((record) => batch.delete(record.ref));
    await batch.commit();
  }
}

async function deleteUserNoteRecords(uid: string): Promise<void> {
  const db = getFirestore();
  const noteRef = db.collection("notes").doc(uid);
  const connections = noteRef.collection("connections");
  while (true) {
    const page = await connections.limit(450).get();
    if (page.empty) break;
    const batch = db.batch();
    page.docs.forEach((record) => batch.delete(record.ref));
    await batch.commit();
  }
  await noteRef.delete();
}

async function anonymizeProfileAndRemovePrivateData(uid: string): Promise<void> {
  const db = getFirestore();
  const profileRef = db.collection("profiles").doc(uid);
  const [profileSnapshot, privateSnapshot, settingsSnapshot] = await Promise.all([
    profileRef.get(),
    db.collection("user_private").doc(uid).get(),
    db.collection("user_settings").doc(uid).get(),
  ]);
  const oldProfile = profileSnapshot.data() ?? {};
  const username = typeof oldProfile.username === "string" ? oldProfile.username.toLowerCase() : "";
  const batch = db.batch();

  if (username && USERNAME_PATTERN.test(username)) {
    const reservationRef = db.collection("usernames").doc(username);
    const reservation = await reservationRef.get();
    if (reservation.exists && reservation.data()?.uid === uid) batch.delete(reservationRef);
  }
  if (privateSnapshot.exists) batch.delete(privateSnapshot.ref);
  if (settingsSnapshot.exists) batch.delete(settingsSnapshot.ref);

  if (profileSnapshot.exists) batch.delete(profileRef);
  await batch.commit();
  await Promise.all([deleteUserPolicyRecords(uid), deleteUserNoteRecords(uid), deleteUserNotificationTokens(uid)]);
}

async function deleteUserNotificationTokens(uid: string): Promise<void> {
  const db = getFirestore();
  const tokensRef = db.collection("users").doc(uid).collection("notificationTokens");
  while (true) {
    const page = await tokensRef.limit(450).get();
    if (page.empty) break;
    const batch = db.batch();
    page.docs.forEach((docSnap) => batch.delete(docSnap.ref));
    await batch.commit();
  }
}

export const sendCaduxPushNotificationsOnMessage = onDocumentCreated({
  document: "conversations/{conversationId}/messages/{messageId}",
  region: REGION,
}, async (event) => {
  const snapshot = event.data;
  if (!snapshot) return;
  const message = snapshot.data() as Record<string, unknown>;
  const senderId = typeof message.senderId === "string" ? message.senderId : "";
  const kind = typeof message.kind === "string" ? message.kind : "user";
  const text = typeof message.text === "string" ? message.text.trim() : "";
  if (!senderId || senderId === "system" || senderId === DELETED_SENDER_ID || kind === "system" || !text) {
    return;
  }

  const db = getFirestore();
  const { conversationId, messageId } = event.params;
  const [conversationSnap, senderProfileSnap] = await Promise.all([
    db.collection("conversations").doc(conversationId).get(),
    db.collection("profiles").doc(senderId).get(),
  ]);
  if (!conversationSnap.exists) return;

  const conversation = conversationSnap.data() ?? {};
  const memberIds = Array.isArray(conversation.memberIds)
    ? conversation.memberIds.filter((id): id is string => typeof id === "string" && id !== senderId && Boolean(id))
    : [];
  if (memberIds.length === 0) return;

  const senderData = senderProfileSnap.data() ?? {};
  const senderName = typeof senderData.username === "string" && senderData.username
    ? `@${senderData.username}`
    : (typeof senderData.displayName === "string" && senderData.displayName ? senderData.displayName : "Cadux");
  const isGroup = conversation.kind === "group";
  const groupTitle = typeof conversation.title === "string" && conversation.title.trim() ? conversation.title.trim() : "Group chat";
  const title = isGroup ? groupTitle : senderName;

  const messagesToSend: OutboundFcmMessage[] = [];

  await Promise.all(memberIds.map(async (recipientId) => {
    const [settingsSnap, memberStateSnap, tokensSnap] = await Promise.all([
      db.collection("user_settings").doc(recipientId).get(),
      db.collection("conversations").doc(conversationId).collection("memberState").doc(recipientId).get(),
      db.collection("users").doc(recipientId).collection("notificationTokens").limit(10).get(),
    ]);
    if (tokensSnap.empty) return;

    const settings = settingsSnap.data() ?? {};
    const memberState = memberStateSnap.data() ?? {};
    if (
      settings.notificationsEnabled === false
      || memberState.muted === true
      || memberState.locked === true
      || memberState.deletedAt != null
    ) return;

    const showPreview = settings.showMessagePreview !== false;
    const rawPreview = showPreview
      ? (text.length > 160 ? `${text.slice(0, 157)}...` : text)
      : "New message";
    const body = isGroup && showPreview ? `${senderName}: ${rawPreview}` : rawPreview;

    tokensSnap.docs.forEach((tokenDoc) => {
      const tokenData = tokenDoc.data() ?? {};
      const tokenValue = tokenData.token;
      if (typeof tokenValue !== "string" || !tokenValue) return;
      const platform = tokenData.platform === "android" ? "android" : "web";
      const dataPayload = {
        type: "message",
        conversationId,
        messageId,
        senderId,
        senderName,
        conversationTitle: title,
        previewText: rawPreview,
        isGroup: isGroup ? "true" : "false",
      };
      if (platform === "android") {
        messagesToSend.push({
          token: tokenValue,
          tokenRef: tokenDoc.ref,
          data: dataPayload,
          android: {
            priority: "high",
            ttl: 60_000,
          },
        });
      } else {
        messagesToSend.push({
          token: tokenValue,
          tokenRef: tokenDoc.ref,
          notification: { title, body },
          data: dataPayload,
          webpush: {
            fcmOptions: {
              link: `/app/chat/${encodeURIComponent(conversationId)}`,
            },
          },
        });
      }
    });
  }));

  await dispatchFcmWithTokenCleanup(messagesToSend, "message-notification");
});

export const sendCaduxPushNotificationsOnCall = onDocumentCreated({
  document: "calls/{callId}",
  region: REGION,
}, async (event) => {
  const snapshot = event.data;
  if (!snapshot) return;
  const callData = snapshot.data() as Record<string, unknown>;
  if (callData.status !== "ringing") return;
  const callerId = typeof callData.callerId === "string" ? callData.callerId : "";
  const calleeId = typeof callData.calleeId === "string" ? callData.calleeId : "";
  const conversationId = typeof callData.conversationId === "string" ? callData.conversationId : "";
  const callType = callData.callType === "video" ? "video" : "audio";
  if (!callerId || !calleeId || callerId === calleeId || !conversationId) return;

  const createdAtRaw = callData.createdAt as { toMillis?: () => number } | undefined;
  const createdAtMs = typeof createdAtRaw?.toMillis === "function" ? createdAtRaw.toMillis() : Date.now();
  const expiresAtMs = createdAtMs + CALL_RING_TTL_MS;
  if (Date.now() >= expiresAtMs) return;

  const db = getFirestore();
  const { callId } = event.params;
  const [callerProfileSnap, settingsSnap, memberStateSnap, calleeTokensSnap, callerTokensSnap] = await Promise.all([
    db.collection("profiles").doc(callerId).get(),
    db.collection("user_settings").doc(calleeId).get(),
    db.collection("conversations").doc(conversationId).collection("memberState").doc(calleeId).get(),
    db.collection("users").doc(calleeId).collection("notificationTokens").limit(20).get(),
    db.collection("users").doc(callerId).collection("notificationTokens").limit(20).get(),
  ]);
  if (calleeTokensSnap.empty) return;
  const settings = settingsSnap.data() ?? {};
  const memberState = memberStateSnap.data() ?? {};
  if (settings.notificationsEnabled === false || memberState.muted === true) return;

  const callerTokenSet = new Set<string>();
  callerTokensSnap.docs.forEach((docSnap) => {
    const val = docSnap.data()?.token;
    if (typeof val === "string" && val) callerTokenSet.add(val);
  });

  const caller = callerProfileSnap.data() ?? {};
  const callerName = typeof caller.displayName === "string" && caller.displayName.trim()
    ? caller.displayName.trim()
    : (typeof caller.username === "string" && caller.username ? `@${caller.username}` : "Cadux member");
  const callerAvatarEmoji = typeof caller.profileAvatar === "string" && caller.profileAvatar
    ? caller.profileAvatar
    : "🙂";
  const rawAvatarUrl = typeof caller.googlePhotoUrl === "string" ? caller.googlePhotoUrl.trim() : "";
  const callerAvatarUrl = /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\//i.test(rawAvatarUrl) ? rawAvatarUrl : "";
  const callLabel = callType === "video" ? "Incoming video call" : "Incoming voice call";

  const seenTokens = new Set<string>();
  const outbound: OutboundFcmMessage[] = [];
  calleeTokensSnap.docs.forEach((tokenDoc) => {
    const tokenData = tokenDoc.data() ?? {};
    const tokenValue = tokenData.token;
    if (typeof tokenValue !== "string" || !tokenValue) return;
    if (callerTokenSet.has(tokenValue) || seenTokens.has(tokenValue)) return;
    seenTokens.add(tokenValue);

    const platform = tokenData.platform === "android" ? "android" : "web";
    const dataPayload = {
      type: "incoming_call",
      callId,
      conversationId,
      callerId,
      calleeId,
      callerName,
      callerAvatarEmoji,
      callerAvatarUrl,
      callType,
      createdAtMs: String(createdAtMs),
      expiresAtMs: String(expiresAtMs),
    };
    if (platform === "android") {
      // Data-only high-priority push wakes CaduxFirebaseMessagingService even when backgrounded
      // or swiped from recents so IncomingCallActivity & system RingtoneManager run natively.
      outbound.push({
        token: tokenValue,
        tokenRef: tokenDoc.ref,
        data: dataPayload,
        android: {
          priority: "high",
          collapseKey: safeCollapseKey("incoming_call", callId),
          ttl: 40_000,
        },
      });
    } else {
      outbound.push({
        token: tokenValue,
        tokenRef: tokenDoc.ref,
        notification: { title: callerName, body: callLabel },
        data: dataPayload,
        webpush: {
          headers: { TTL: "40" },
          fcmOptions: {
            link: `/app/chat/${encodeURIComponent(conversationId)}?callId=${encodeURIComponent(callId)}`,
          },
        },
      });
    }
  });

  await dispatchFcmWithTokenCleanup(outbound, "incoming-call-notification");
});

export const sendCaduxPushOnCallStatusChange = onDocumentUpdated({
  document: "calls/{callId}",
  region: REGION,
}, async (event) => {
  const beforeData = event.data?.before.data() as Record<string, unknown> | undefined;
  const afterData = event.data?.after.data() as Record<string, unknown> | undefined;
  if (!beforeData || !afterData) return;
  const prevStatus = typeof beforeData.status === "string" ? beforeData.status : "";
  const nextStatus = typeof afterData.status === "string" ? afterData.status : "";
  if (prevStatus !== "ringing" || nextStatus === "ringing" || !nextStatus) return;

  const callerId = typeof afterData.callerId === "string" ? afterData.callerId : "";
  const calleeId = typeof afterData.calleeId === "string" ? afterData.calleeId : "";
  if (!calleeId) return;
  const db = getFirestore();
  const [calleeTokensSnap, callerTokensSnap] = await Promise.all([
    db.collection("users").doc(calleeId).collection("notificationTokens").limit(20).get(),
    callerId
      ? db.collection("users").doc(callerId).collection("notificationTokens").limit(20).get()
      : Promise.resolve(null),
  ]);
  if (calleeTokensSnap.empty) return;

  const callerTokenSet = new Set<string>();
  callerTokensSnap?.docs.forEach((docSnap) => {
    const val = docSnap.data()?.token;
    if (typeof val === "string" && val) callerTokenSet.add(val);
  });

  const { callId } = event.params;
  const seenTokens = new Set<string>();
  const outbound: OutboundFcmMessage[] = [];
  calleeTokensSnap.docs.forEach((tokenDoc) => {
    const tokenData = tokenDoc.data() ?? {};
    const tokenValue = tokenData.token;
    if (typeof tokenValue !== "string" || !tokenValue) return;
    if (tokenData.platform !== "android") return;
    if (callerTokenSet.has(tokenValue) || seenTokens.has(tokenValue)) return;
    seenTokens.add(tokenValue);

    outbound.push({
      token: tokenValue,
      tokenRef: tokenDoc.ref,
      data: {
        type: "call_state",
        callId,
        calleeId,
        status: nextStatus,
      },
      android: {
        priority: "high",
        collapseKey: safeCollapseKey("call_state", callId),
        ttl: 30_000,
      },
    });
  });

  await dispatchFcmWithTokenCleanup(outbound, "call-state-update");
});

async function finalizeDeletion(uid: string, jobRef: DocumentReference): Promise<void> {
  try {
    await getAuth().deleteUser(uid);
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "auth/user-not-found")) throw error;
  }
  await jobRef.set({
    uid,
    status: "completed",
    completedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

// A trusted trigger independently finishes the last step. If a callable
// execution is interrupted after deleting Auth but before writing completion,
// this retried trigger can complete the job without the deleted user's token.
export const finalizeCaduxAccountDeletion = onDocumentWritten({
  document: "account_deletion_jobs/{uid}",
  retry: true,
  region: REGION,
}, async (event) => {
  if (!event.data?.after.exists || event.data.after.data()?.status !== "readyToDeleteAuth") return;
  const uid = event.params.uid;
  await finalizeDeletion(uid, getFirestore().collection("account_deletion_jobs").doc(uid));
});

export const deleteCaduxAccount = onCall({
  region: REGION,
  timeoutSeconds: 540,
  memory: "1GiB",
}, async (request) => {
  const authenticated = request.auth;
  if (!authenticated) throw new HttpsError("unauthenticated", "Sign in to delete your Cadux account.");
  const uid = authenticated.uid;
  if (request.data?.confirm !== true) throw new HttpsError("invalid-argument", "Confirm the account deletion request.");

  const now = Math.floor(Date.now() / 1000);
  const authTime = Number(authenticated.token.auth_time);
  if (!Number.isSafeInteger(authTime) || authTime <= 0 || authTime > now + 60 || now - authTime > 300) {
    throw new HttpsError("failed-precondition", "Reauthenticate with Google, then retry account deletion.");
  }

  const db = getFirestore();
  const profileRef = db.collection("profiles").doc(uid);
  const jobRef = db.collection("account_deletion_jobs").doc(uid);
  await db.runTransaction(async (transaction) => {
    const [profileSnapshot, jobSnapshot] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(jobRef),
    ]);
    if (!profileSnapshot.exists && !jobSnapshot.exists) throw new HttpsError("failed-precondition", "The Cadux profile was not found.");
    const status = profileSnapshot.data()?.accountStatus;
    if (profileSnapshot.exists && status !== "deleted") {
      transaction.update(profileRef, { accountStatus: "pendingDeletion", updatedAt: FieldValue.serverTimestamp() });
    }
    if (!jobSnapshot.exists || jobSnapshot.data()?.status !== "completed") {
      transaction.set(jobRef, {
        uid,
        status: "processing",
        requestedAt: jobSnapshot.data()?.requestedAt ?? FieldValue.serverTimestamp(),
        processedConversationCount: jobSnapshot.data()?.processedConversationCount ?? 0,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    }
  });

  try {
    const processedConversationCount = await removeConversationMembership(uid, jobRef);
    await anonymizeProfileAndRemovePrivateData(uid);
    await jobRef.set({ uid, status: "readyToDeleteAuth", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    await finalizeDeletion(uid, jobRef);
    return { deleted: true, processedConversationCount };
  } catch (error) {
    await jobRef.set({ status: "pendingRetry", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    if (error instanceof HttpsError) throw error;
    console.error("Cadux account deletion did not complete", { operation: "account-deletion", errorCode: typeof error === "object" && error !== null && "code" in error ? error.code : "unknown" });
    throw new HttpsError("internal", "Account deletion could not be confirmed. Your account may be pending deletion; sign in again and retry.");
  }
});
