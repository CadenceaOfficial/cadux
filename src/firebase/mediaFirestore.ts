import {
  collection,
  collectionGroup,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
  type Unsubscribe,
} from "firebase/firestore";
import type { MediaDeliveryRecord, MediaMessage } from "../domain/media";
import { requireFirestore } from "./client";

/**
 * Subscribe to the newest 100 media messages in a conversation.
 * Kept strictly in `conversations/{conversationId}/mediaMessages`, separate from text `messages`.
 */
export function subscribeConversationMedia(
  conversationId: string,
  onValue: (items: MediaMessage[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  try {
    const db = requireFirestore();
    const q = query(
      collection(db, "conversations", conversationId, "mediaMessages"),
      orderBy("createdAt", "desc"),
      limit(100),
    );
    return onSnapshot(
      q,
      (snapshot) => {
        const items = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<MediaMessage, "id">),
        }));
        items.sort((left, right) => {
          const leftMs = left.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
          const rightMs = right.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
          return leftMs - rightMs || left.id.localeCompare(right.id);
        });
        onValue(items);
      },
      (err) => onError(err instanceof Error ? err : new Error("Could not load media messages.")),
    );
  } catch (err) {
    onValue([]);
    onError(err instanceof Error ? err : new Error("Could not subscribe to media messages."));
    return () => undefined;
  }
}

/**
 * Cross-conversation collection-group listener for a user's pending/awaiting media deliveries.
 * Uses the owner-scoped `(uid, status, createdAt)` index and strictly enforces `uid == currentUser.uid`.
 */
export function subscribePendingUserMediaDeliveries(
  uid: string,
  onValue: (items: Array<MediaDeliveryRecord & { conversationId: string; mediaId: string }>) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  try {
    const db = requireFirestore();
    const q = query(
      collectionGroup(db, "deviceDeliveries"),
      where("uid", "==", uid),
      where("status", "in", ["pending", "pending_key"]),
      orderBy("createdAt", "asc"),
      limit(100),
    );
    return onSnapshot(
      q,
      (snapshot) => {
        const out: Array<MediaDeliveryRecord & { conversationId: string; mediaId: string }> = [];
        for (const docSnap of snapshot.docs) {
          // Path: conversations/{conversationId}/mediaMessages/{mediaId}/deviceDeliveries/{targetKey}
          const segments = docSnap.ref.path.split("/");
          if (segments.length >= 6 && segments[0] === "conversations" && segments[2] === "mediaMessages") {
            out.push({
              id: docSnap.id,
              conversationId: segments[1],
              mediaId: segments[3],
              ...(docSnap.data() as Omit<MediaDeliveryRecord, "id">),
            });
          }
        }
        onValue(out);
      },
      (err) => {
        if (onError) onError(err instanceof Error ? err : new Error("Pending media sync failed."));
      },
    );
  } catch (err) {
    onValue([]);
    if (onError) onError(err instanceof Error ? err : new Error("Pending media sync failed."));
    return () => undefined;
  }
}
