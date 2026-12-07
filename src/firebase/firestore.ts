import {
  Timestamp,
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from "firebase/firestore";
import type { User } from "firebase/auth";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION, sha256Text, TERMS_POLICY_CONTENT } from "../domain/policies";
import type { ChatMessage, Conversation, UserProfile, UserSettings } from "../domain/models";
import type { ThemeName } from "../domain/models";
import { requireFirestore } from "./client";

export interface OnboardingInput {
  user: User;
  displayName: string;
  dateOfBirth: Date;
  theme: ThemeName;
}

export function acceptanceDocumentId(userId: string): string {
  return `${userId}_terms_${TERMS_POLICY_VERSION}`;
}

export async function completeOnboarding({ user, displayName, dateOfBirth, theme }: OnboardingInput): Promise<void> {
  if (await sha256Text(TERMS_POLICY_CONTENT) !== TERMS_POLICY_HASH) {
    throw new Error("The current Terms placeholder hash does not match the shared policy registry.");
  }
  const token = await user.getIdTokenResult();
  const authTime = Number(token.claims.auth_time);
  if (!Number.isSafeInteger(authTime) || authTime <= 0) {
    throw new Error("A valid authenticated session is required to record policy acceptance.");
  }

  const db = requireFirestore();
  const uid = user.uid;
  const acceptanceId = acceptanceDocumentId(uid);
  const batch = writeBatch(db);
  batch.set(doc(db, "user_private", uid), {
    userId: uid,
    dateOfBirth: Timestamp.fromDate(dateOfBirth),
    adultSelfDeclaration: true,
    createdAt: serverTimestamp(),
  });
  batch.set(doc(db, "user_policy_acceptances", acceptanceId), {
    userId: uid,
    policyType: "terms",
    policyVersion: TERMS_POLICY_VERSION,
    policyHash: TERMS_POLICY_HASH,
    accepted: true,
    acceptedAt: serverTimestamp(),
    consentMethod: "explicit_checkbox",
    source: "web_onboarding",
    sessionReference: authTime,
    acceptanceId,
  });
  batch.set(doc(db, "profiles", uid), {
    displayName: displayName.trim(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, "user_settings", uid), {
    theme,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await batch.commit();
}

export async function getUserProfile(userId: string): Promise<UserProfile | null> {
  const snapshot = await getDoc(doc(requireFirestore(), "profiles", userId));
  return snapshot.exists() ? snapshot.data() as UserProfile : null;
}

export async function getUserSettings(userId: string): Promise<UserSettings | null> {
  const snapshot = await getDoc(doc(requireFirestore(), "user_settings", userId));
  return snapshot.exists() ? snapshot.data() as UserSettings : null;
}

export async function updateUserProfile(userId: string, displayName: string): Promise<void> {
  await updateDoc(doc(requireFirestore(), "profiles", userId), {
    displayName: displayName.trim(),
    updatedAt: serverTimestamp(),
  });
}

export async function saveTheme(userId: string, theme: "light" | "dark"): Promise<void> {
  const db = requireFirestore();
  const reference = doc(db, "user_settings", userId);
  const snapshot = await getDoc(reference);
  if (snapshot.exists()) {
    await updateDoc(reference, { theme, updatedAt: serverTimestamp() });
  } else {
    await setDoc(reference, { theme, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  }
}

export async function findProfileById(userId: string): Promise<UserProfile | null> {
  const safeUid = userId.trim();
  if (!safeUid || safeUid.includes("/")) return null;
  return getUserProfile(safeUid);
}

export async function createDirectConversation(currentUserId: string, otherUserId: string): Promise<string> {
  const db = requireFirestore();
  const peer = otherUserId.trim();
  if (!peer || peer === currentUserId || peer.includes("/")) {
    throw new Error("Enter another Cadux user's exact ID.");
  }
  const profile = await findProfileById(peer);
  if (!profile) throw new Error("That user was not found or is not eligible to use Cadux.");

  const ids = [currentUserId, peer].sort();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ids.join(":")));
  const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const conversationId = `dm_${key}`;
  const reference = doc(db, "conversations", conversationId);
  const existing = await getDoc(reference);
  if (existing.exists()) return conversationId;

  await setDoc(reference, {
    kind: "direct",
    title: "",
    memberIds: ids,
    createdBy: currentUserId,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    lastMessageText: "",
    lastMessageId: null,
    lastMessageSenderId: "",
    lastMessageAt: null,
    disappearingAfterSeconds: 0,
  });
  return conversationId;
}

export async function createGroupConversation(currentUserId: string, title: string, userIds: string[]): Promise<string> {
  const db = requireFirestore();
  const members = Array.from(new Set([currentUserId, ...userIds.map((id) => id.trim()).filter(Boolean)]));
  if (members.length < 2 || members.length > 7) throw new Error("A group needs 2 to 7 distinct members, including you.");
  if (members.some((id) => id.includes("/"))) throw new Error("One of the user IDs is invalid.");
  const otherUsers = members.filter((id) => id !== currentUserId);
  const profiles = await Promise.all(otherUsers.map(findProfileById));
  if (profiles.some((profile) => profile === null)) throw new Error("A group member was not found or is not eligible to use Cadux.");

  const reference = doc(collection(db, "conversations"));
  await setDoc(reference, {
    kind: "group",
    title: title.trim(),
    memberIds: members,
    createdBy: currentUserId,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    lastMessageText: "",
    lastMessageId: null,
    lastMessageSenderId: "",
    lastMessageAt: null,
    disappearingAfterSeconds: 0,
  });
  return reference.id;
}

export function subscribeConversations(
  userId: string,
  onValue: (conversations: Array<Conversation & { id: string }>) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const db = requireFirestore();
  const conversationsQuery = query(
    collection(db, "conversations"),
    where("memberIds", "array-contains", userId),
    orderBy("updatedAt", "desc"),
    limit(50),
  );
  return onSnapshot(conversationsQuery, (snapshot) => {
    onValue(snapshot.docs.map((item) => ({ id: item.id, ...item.data() as Conversation })));
  }, onError);
}

export function subscribeMessages(
  conversationId: string,
  onValue: (messages: ChatMessage[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const db = requireFirestore();
  const messages = new Map<string, ChatMessage>();
  let neverReady = false;
  let expiringReady = false;
  let neverError: Error | null = null;
  let expiringError: Error | null = null;

  const publish = () => {
    if (neverError || expiringError) return onError(neverError ?? expiringError ?? new Error("Could not load messages."));
    if (!neverReady || !expiringReady) return;
    onValue(Array.from(messages.values()).sort((left, right) => left.createdAt.toMillis() - right.createdAt.toMillis()));
  };

  const base = collection(db, "conversations", conversationId, "messages");
  const unexpiredQuery = query(base, where("neverExpires", "==", false), where("expiresAt", ">", Timestamp.now()), orderBy("expiresAt"), orderBy("createdAt", "desc"), limit(100));
  const permanentQuery = query(base, where("neverExpires", "==", true), orderBy("createdAt", "desc"), limit(100));

  const unsubs = [
    onSnapshot(permanentQuery, (snapshot) => {
      for (const [id, message] of messages) if (message.neverExpires) messages.delete(id);
      snapshot.docs.forEach((item) => messages.set(item.id, { id: item.id, ...item.data() as Omit<ChatMessage, "id"> }));
      neverReady = true;
      publish();
    }, (error) => { neverError = error; publish(); }),
    onSnapshot(unexpiredQuery, (snapshot) => {
      for (const [id, message] of messages) if (!message.neverExpires) messages.delete(id);
      snapshot.docs.forEach((item) => messages.set(item.id, { id: item.id, ...item.data() as Omit<ChatMessage, "id"> }));
      expiringReady = true;
      publish();
    }, (error) => { expiringError = error; publish(); }),
  ];
  return () => unsubs.forEach((unsubscribe) => unsubscribe());
}

export async function sendMessage(conversationId: string, userId: string, text: string): Promise<void> {
  const content = text.trim();
  if (!content || content.length > 4000) throw new Error("Messages must contain 1 to 4,000 characters.");
  const db = requireFirestore();
  const conversationRef = doc(db, "conversations", conversationId);
  const conversation = await getDoc(conversationRef);
  if (!conversation.exists()) throw new Error("Conversation not found.");
  const durationSeconds = Number(conversation.data().disappearingAfterSeconds ?? 0);
  const neverExpires = durationSeconds === 0;
  const messageRef = doc(collection(db, "conversations", conversationId, "messages"));
  const batch = writeBatch(db);
  batch.set(messageRef, {
    senderId: userId,
    text: content,
    createdAt: serverTimestamp(),
    neverExpires,
    expiresAt: neverExpires ? null : Timestamp.fromMillis(Date.now() + durationSeconds * 1000),
  });
  batch.update(conversationRef, {
    lastMessageText: neverExpires ? content.slice(0, 4000) : "Disappearing message",
    lastMessageId: messageRef.id,
    lastMessageSenderId: userId,
    lastMessageAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await batch.commit();
}

export async function deleteMessage(conversationId: string, messageId: string): Promise<void> {
  const db = requireFirestore();
  const conversationRef = doc(db, "conversations", conversationId);
  const messageRef = doc(db, "conversations", conversationId, "messages", messageId);
  await runTransaction(db, async (transaction) => {
    const [messageSnapshot, conversationSnapshot] = await Promise.all([
      transaction.get(messageRef),
      transaction.get(conversationRef),
    ]);
    if (!messageSnapshot.exists()) return;
    const message = messageSnapshot.data() as Omit<ChatMessage, "id">;
    transaction.delete(messageRef);
    if (!conversationSnapshot.exists()) return;
    const conversation = conversationSnapshot.data() as Conversation;
    if (conversation.lastMessageAt?.isEqual(message.createdAt) && conversation.lastMessageSenderId === message.senderId) {
      transaction.update(conversationRef, {
        lastMessageText: "Message deleted",
        lastMessageId: messageId,
        lastMessageSenderId: message.senderId,
        lastMessageAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  });
}

export async function updateDisappearingDuration(conversationId: string, seconds: number): Promise<void> {
  if (![0, 60, 3600, 86400, 604800].includes(seconds)) throw new Error("That message duration is not supported.");
  await updateDoc(doc(requireFirestore(), "conversations", conversationId), {
    disappearingAfterSeconds: seconds,
    updatedAt: serverTimestamp(),
  });
}
