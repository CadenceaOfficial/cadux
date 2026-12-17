import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from "firebase/firestore";
import type { CallIceCandidateRecord, CallRecord, CallSdpPayload, CallType } from "../domain/models";
import { requireFirestore } from "../firebase/client";
import { subscribeWithReconnect } from "../firebase/connection";
import type { SerializedIceCandidate } from "./webrtcEngine";

export type CandidateCollectionName = "callerCandidates" | "calleeCandidates";

export interface CreateCallInput {
  conversationId: string;
  callerId: string;
  calleeId: string;
  callType: CallType;
  offer: CallSdpPayload;
}

export function allocateCallId(): string {
  return doc(collection(requireFirestore(), "calls")).id;
}

export async function createCallRecord(
  callId: string,
  { conversationId, callerId, calleeId, callType, offer }: CreateCallInput,
): Promise<string> {
  const db = requireFirestore();
  await setDoc(doc(db, "calls", callId), {
    conversationId,
    callerId,
    calleeId,
    participantIds: [callerId, calleeId],
    callType,
    status: "ringing",
    offer: { type: "offer", sdp: offer.sdp },
    answer: null,
    createdAt: serverTimestamp(),
    answeredAt: null,
    endedAt: null,
    durationSec: 0,
    endReason: null,
    updatedAt: serverTimestamp(),
  });
  return callId;
}

export async function acceptCallRecord(callId: string, answer: CallSdpPayload): Promise<void> {
  const db = requireFirestore();
  await updateDoc(doc(db, "calls", callId), {
    status: "accepted",
    answer: { type: "answer", sdp: answer.sdp },
    answeredAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
}

export async function rejectCallRecord(callId: string, endReason = "rejected"): Promise<void> {
  const db = requireFirestore();
  await updateDoc(doc(db, "calls", callId), {
    status: "rejected",
    endedAt: serverTimestamp(),
    durationSec: 0,
    endReason: (endReason.trim() || "rejected").slice(0, 48),
    updatedAt: serverTimestamp(),
  });
}

export async function cancelCallRecord(
  callId: string,
  status: "cancelled" | "missed",
  endReason?: string,
): Promise<void> {
  const db = requireFirestore();
  await updateDoc(doc(db, "calls", callId), {
    status,
    endedAt: serverTimestamp(),
    durationSec: 0,
    endReason: (endReason ?? status).slice(0, 48),
    updatedAt: serverTimestamp(),
  });
}

export async function endCallRecord(
  callId: string,
  status: "ended" | "failed",
  durationSec: number,
  endReason: string,
): Promise<void> {
  const db = requireFirestore();
  const safeDuration = Number.isFinite(durationSec) ? Math.max(0, Math.min(86400, Math.floor(durationSec))) : 0;
  await updateDoc(doc(db, "calls", callId), {
    status,
    endedAt: serverTimestamp(),
    durationSec: safeDuration,
    endReason: endReason.slice(0, 48),
    updatedAt: serverTimestamp(),
  });
}

export async function updateCallRestartOffer(callId: string, offer: CallSdpPayload): Promise<void> {
  const db = requireFirestore();
  await updateDoc(doc(db, "calls", callId), {
    offer: { type: "offer", sdp: offer.sdp },
    updatedAt: serverTimestamp(),
  });
}

export async function updateCallRestartAnswer(callId: string, answer: CallSdpPayload): Promise<void> {
  const db = requireFirestore();
  await updateDoc(doc(db, "calls", callId), {
    answer: { type: "answer", sdp: answer.sdp },
    updatedAt: serverTimestamp(),
  });
}

export async function publishCallIceCandidate(
  callId: string,
  side: CandidateCollectionName,
  senderId: string,
  candidate: SerializedIceCandidate,
): Promise<void> {
  const db = requireFirestore();
  const candidateRef = doc(collection(db, "calls", callId, side));
  await setDoc(candidateRef, {
    senderId,
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid || null,
    sdpMLineIndex: typeof candidate.sdpMLineIndex === "number" ? candidate.sdpMLineIndex : null,
    createdAt: serverTimestamp(),
  });
}

export async function getCallRecord(callId: string): Promise<CallRecord | null> {
  const safeId = callId.trim();
  if (!safeId) return null;
  const ref = doc(requireFirestore(), "calls", safeId);
  try {
    const serverSnap = await getDocFromServer(ref);
    if (!serverSnap.exists()) return null;
    return { id: serverSnap.id, ...(serverSnap.data() as Omit<CallRecord, "id">) };
  } catch {
    const cachedSnap = await getDoc(ref);
    if (!cachedSnap.exists()) return null;
    return { id: cachedSnap.id, ...(cachedSnap.data() as Omit<CallRecord, "id">) };
  }
}

export function subscribeUserCalls(
  userId: string,
  onValue: (calls: CallRecord[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const db = requireFirestore();
  const callsQuery = query(
    collection(db, "calls"),
    where("participantIds", "array-contains", userId),
    orderBy("createdAt", "desc"),
    limit(50),
  );
  return subscribeWithReconnect(
    (onReconnectError) =>
      onSnapshot(
        callsQuery,
        (snapshot) => {
          const items = snapshot.docs.map((item) => ({ id: item.id, ...(item.data() as Omit<CallRecord, "id">) }));
          items.sort((left, right) => {
            const leftMs = left.createdAt?.toMillis?.() ?? 0;
            const rightMs = right.createdAt?.toMillis?.() ?? 0;
            return rightMs - leftMs || left.id.localeCompare(right.id);
          });
          onValue(items);
        },
        onReconnectError,
      ),
    onError,
    "subscribeUserCalls",
  );
}

export interface CallHistoryVisibility {
  clearedAtMs: number | null;
  hiddenCallIds: Set<string>;
  loaded: boolean;
}

export function subscribeCallHistoryVisibility(
  userId: string,
  onValue: (visibility: CallHistoryVisibility) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const db = requireFirestore();
  const stateRef = doc(db, "call_history_state", userId);
  const hiddenQuery = collection(db, "call_history_state", userId, "hiddenCalls");
  let clearedAtMs: number | null = null;
  let hiddenCallIds = new Set<string>();
  let stateLoaded = false;
  let hiddenLoaded = false;
  const publish = () => {
    if (stateLoaded && hiddenLoaded) onValue({ clearedAtMs, hiddenCallIds, loaded: true });
  };
  const stateUnsubscribe = subscribeWithReconnect(
    (onReconnectError) => onSnapshot(stateRef, (snapshot) => {
      const timestamp = snapshot.data()?.clearedAt;
      clearedAtMs = timestamp instanceof Timestamp ? timestamp.toMillis() : null;
      stateLoaded = true;
      publish();
    }, onReconnectError),
    onError,
    "callHistoryVisibility",
  );
  const hiddenUnsubscribe = subscribeWithReconnect(
    (onReconnectError) => onSnapshot(query(hiddenQuery, where("userId", "==", userId)), (snapshot) => {
      hiddenCallIds = new Set(snapshot.docs.map((item) => item.id));
      hiddenLoaded = true;
      publish();
    }, onReconnectError),
    onError,
    "hiddenCallHistory",
  );
  return () => {
    stateUnsubscribe();
    hiddenUnsubscribe();
  };
}

export async function hideCallHistoryEntry(userId: string, callId: string): Promise<void> {
  if (!userId || userId.includes("/") || !callId || callId.includes("/")) {
    throw new Error("A valid account and call record are required.");
  }
  await setDoc(doc(requireFirestore(), "call_history_state", userId, "hiddenCalls", callId), {
    userId,
    callId,
    hiddenAt: serverTimestamp(),
  });
}

export async function clearCallHistoryForUser(userId: string): Promise<void> {
  if (!userId || userId.includes("/")) throw new Error("A valid account is required to clear call history.");
  const db = requireFirestore();
  const reference = doc(db, "call_history_state", userId);
  await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(reference);
    if (snapshot.exists()) {
      transaction.update(reference, { clearedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    } else {
      transaction.set(reference, {
        userId,
        clearedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  });
}

export function subscribeCallRecord(
  callId: string,
  onValue: (call: CallRecord | null) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const db = requireFirestore();
  return subscribeWithReconnect(
    (onReconnectError) =>
      onSnapshot(
        doc(db, "calls", callId),
        (snapshot) => {
          if (!snapshot.exists()) {
            onValue(null);
            return;
          }
          onValue({ id: snapshot.id, ...(snapshot.data() as Omit<CallRecord, "id">) });
        },
        onReconnectError,
      ),
    onError,
    `subscribeCallRecord:${callId}`,
  );
}

export function subscribeRemoteIceCandidates(
  callId: string,
  remoteSide: CandidateCollectionName,
  onCandidates: (candidates: CallIceCandidateRecord[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const db = requireFirestore();
  const candidatesQuery = query(
    collection(db, "calls", callId, remoteSide),
    orderBy("createdAt", "desc"),
    limit(100),
  );
  return subscribeWithReconnect(
    (onReconnectError) =>
      onSnapshot(
        candidatesQuery,
        (snapshot) => {
          const records = snapshot
            .docChanges()
            .filter((change) => change.type === "added")
            .map((change) => ({
              id: change.doc.id,
              ...(change.doc.data() as Omit<CallIceCandidateRecord, "id">),
            }));
          if (records.length > 0) {
            records.sort((left, right) => {
              const leftMs = left.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
              const rightMs = right.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
              return leftMs - rightMs || left.id.localeCompare(right.id);
            });
            onCandidates(records);
          }
        },
        onReconnectError,
      ),
    onError,
    `subscribeRemoteIceCandidates:${callId}:${remoteSide}`,
  );
}
