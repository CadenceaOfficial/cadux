import {
  Timestamp,
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentReference,
  type Unsubscribe,
} from "firebase/firestore";
import type { User } from "firebase/auth";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION, sha256Text, TERMS_POLICY_CONTENT } from "../domain/policies";
import type { ChatMessage, Conversation, ConversationMemberState, ConversationReadReceipt, MessageReplyMetadata, UserNote, UserProfile, UserSettings } from "../domain/models";
import type { ThemeName } from "../domain/models";
import { isValidGooglePhotoUrl } from "../domain/avatars";
import { DEFAULT_NOTE_COLOR, isNoteColorId, normalizeNoteText, noteValidationError, type NoteColorId } from "../domain/notes";
import { normalizeUsername, PROFILE_AVATARS, type ProfileAvatar, usernameValidationError } from "../domain/usernames";
import { requireFirestore } from "./client";
import {
  computeBackoffWithJitter,
  isTransientConnectionError,
  recordConnectionDiagnostic,
  runWithConnectionRecovery,
} from "./connection";

export interface OnboardingInput {
  user: User;
  displayName: string;
  username: string;
  dateOfBirth: Date;
  theme: ThemeName;
}

export function acceptanceDocumentId(userId: string): string {
  return `${userId}_terms_${TERMS_POLICY_VERSION}`;
}

export async function completeOnboarding({ user, displayName, username, dateOfBirth, theme }: OnboardingInput): Promise<void> {
  const normalizedUsername = normalizeUsername(username);
  const usernameError = usernameValidationError(username);
  if (usernameError) throw new Error(usernameError);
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
    username: normalizedUsername,
    profileAvatar: PROFILE_AVATARS[0],
    accountStatus: "active",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, "usernames", normalizedUsername), {
    uid,
    createdAt: serverTimestamp(),
  });
  batch.set(doc(db, "user_settings", uid), {
    theme,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await batch.commit();
}

export async function checkUsernameAvailability(value: string): Promise<"available" | "taken"> {
  const error = usernameValidationError(value);
  if (error) throw new Error(error);
  const snapshot = await getDoc(doc(requireFirestore(), "usernames", normalizeUsername(value)));
  return snapshot.exists() ? "taken" : "available";
}

export async function changeUsername(userId: string, value: string): Promise<void> {
  const nextUsername = normalizeUsername(value);
  const validationError = usernameValidationError(value);
  if (validationError) throw new Error(validationError);
  const db = requireFirestore();
  const profileRef = doc(db, "profiles", userId);
  const nextUsernameRef = doc(db, "usernames", nextUsername);

  await runTransaction(db, async (transaction) => {
    const [profileSnapshot, nextUsernameSnapshot] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(nextUsernameRef),
    ]);
    if (!profileSnapshot.exists()) throw new Error("Your Cadux profile could not be found.");
    const profile = profileSnapshot.data() as UserProfile;
    const previousUsername = profile.username ? normalizeUsername(profile.username) : "";
    if (previousUsername === nextUsername) return;
    if (nextUsernameSnapshot.exists()) throw new Error("That username is already taken.");

    const previousUsernameRef = previousUsername ? doc(db, "usernames", previousUsername) : null;
    const previousReservation = previousUsernameRef ? await transaction.get(previousUsernameRef) : null;
    if (previousReservation?.exists() && previousReservation.data().uid !== userId) {
      throw new Error("Your current username reservation is inconsistent. Contact Cadux support.");
    }

    transaction.set(nextUsernameRef, { uid: userId, createdAt: serverTimestamp() });
    transaction.update(profileRef, { username: nextUsername, updatedAt: serverTimestamp() });
    if (previousUsernameRef && previousReservation?.exists()) transaction.delete(previousUsernameRef);
  });
}

function subscribeWithReconnect(
  attach: (onReconnectError: (error: Error) => void) => Unsubscribe,
  onFatalError: (error: Error) => void,
  contextLabel: string,
): Unsubscribe {
  let active = true;
  let retryTimer: number | null = null;
  let attempt = 0;
  let currentUnsub: Unsubscribe = () => undefined;

  const clearTimer = () => {
    if (retryTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const start = () => {
    if (!active) return;
    clearTimer();
    try {
      currentUnsub();
    } catch {
      // Ignore cleanup errors on superseded listeners.
    }
    currentUnsub = attach((error) => {
      if (!active) return;
      if (isTransientConnectionError(error) && attempt < 6) {
        attempt += 1;
        const delayMs = computeBackoffWithJitter(attempt - 1, 600, 12000);
        recordConnectionDiagnostic({
          stage: "firestore-sync",
          status: "retry",
          attempt,
          durationMs: delayMs,
          code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : "listener",
          message: `${contextLabel}: ${error.message}`,
        });
        clearTimer();
        if (typeof window !== "undefined") {
          retryTimer = window.setTimeout(start, delayMs);
        } else {
          onFatalError(error);
        }
        return;
      }
      recordConnectionDiagnostic({
        stage: "firestore-sync",
        status: "error",
        attempt: Math.max(1, attempt),
        durationMs: 0,
        code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : "listener",
        message: `${contextLabel}: ${error.message}`,
      });
      onFatalError(error);
    });
  };

  const onNetworkOrResume = () => {
    if (!active || retryTimer === null) return;
    start();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", onNetworkOrResume);
    window.addEventListener("cadux:app-resume", onNetworkOrResume);
  }

  start();

  return () => {
    active = false;
    clearTimer();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onNetworkOrResume);
      window.removeEventListener("cadux:app-resume", onNetworkOrResume);
    }
    currentUnsub();
  };
}

export async function getUserProfile(userId: string): Promise<UserProfile | null> {
  const snapshot = await runWithConnectionRecovery(
    () => getDoc(doc(requireFirestore(), "profiles", userId)),
    { stage: "firestore-sync", maxAttempts: 2, timeoutMs: 7000 },
  );
  return snapshot.exists() ? snapshot.data() as UserProfile : null;
}

export async function getUserSettings(userId: string): Promise<UserSettings | null> {
  const snapshot = await runWithConnectionRecovery(
    () => getDoc(doc(requireFirestore(), "user_settings", userId)),
    { stage: "firestore-sync", maxAttempts: 2, timeoutMs: 7000 },
  );
  return snapshot.exists() ? snapshot.data() as UserSettings : null;
}

export async function updateUserProfile(userId: string, displayName: string): Promise<void> {
  await updateDoc(doc(requireFirestore(), "profiles", userId), {
    displayName: displayName.trim(),
    updatedAt: serverTimestamp(),
  });
}

export async function updateProfileAvatar(userId: string, avatar: ProfileAvatar): Promise<void> {
  if (!PROFILE_AVATARS.includes(avatar)) throw new Error("Choose an avatar from the available emoji.");
  await updateDoc(doc(requireFirestore(), "profiles", userId), {
    profileAvatar: avatar,
    avatarSource: "emoji",
    updatedAt: serverTimestamp(),
  });
}

export async function updateGoogleProfileAvatar(userId: string, googlePhotoUrl: string, fallbackEmoji?: ProfileAvatar): Promise<void> {
  if (!isValidGooglePhotoUrl(googlePhotoUrl)) {
    throw new Error("A valid Google account profile photo URL could not be verified.");
  }
  const updates: Record<string, unknown> = {
    avatarSource: "google",
    googlePhotoUrl,
    updatedAt: serverTimestamp(),
  };
  if (fallbackEmoji && PROFILE_AVATARS.includes(fallbackEmoji)) {
    updates.profileAvatar = fallbackEmoji;
  }
  await updateDoc(doc(requireFirestore(), "profiles", userId), updates);
}

export function subscribeUserProfile(
  userId: string,
  onValue: (profile: UserProfile | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  const ref = doc(requireFirestore(), "profiles", userId);
  return subscribeWithReconnect(
    (onReconnectError) => onSnapshot(ref, (snap) => onValue(snap.exists() ? snap.data() as UserProfile : null), onReconnectError),
    onError ?? (() => undefined),
    "subscribeUserProfile",
  );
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

export async function saveNotificationSettings(
  userId: string,
  settings: { notificationsEnabled?: boolean; inAppNotifications?: boolean; showMessagePreview?: boolean },
  fallbackTheme: ThemeName = "dark",
): Promise<void> {
  const db = requireFirestore();
  const reference = doc(db, "user_settings", userId);
  await runTransaction(db, async (transaction) => {
    const existing = await transaction.get(reference);
    if (existing.exists()) {
      const updates: Record<string, unknown> = { updatedAt: serverTimestamp() };
      if (typeof settings.notificationsEnabled === "boolean") updates.notificationsEnabled = settings.notificationsEnabled;
      if (typeof settings.inAppNotifications === "boolean") updates.inAppNotifications = settings.inAppNotifications;
      if (typeof settings.showMessagePreview === "boolean") updates.showMessagePreview = settings.showMessagePreview;
      transaction.update(reference, updates);
    } else {
      transaction.set(reference, {
        theme: fallbackTheme,
        notificationsEnabled: settings.notificationsEnabled ?? true,
        inAppNotifications: settings.inAppNotifications ?? true,
        showMessagePreview: settings.showMessagePreview ?? true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  });
}

async function notificationTokenDocId(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 40);
}

export async function saveNotificationToken(userId: string, token: string, platform: "web" | "android"): Promise<void> {
  if (!userId || userId.includes("/") || !token || token.length > 512) return;
  const docId = await notificationTokenDocId(token);
  await setDoc(doc(requireFirestore(), "users", userId, "notificationTokens", docId), {
    token,
    platform,
    updatedAt: serverTimestamp(),
  });
}

export async function removeNotificationToken(userId: string, token: string): Promise<void> {
  if (!userId || userId.includes("/") || !token) return;
  const docId = await notificationTokenDocId(token);
  await deleteDoc(doc(requireFirestore(), "users", userId, "notificationTokens", docId)).catch(() => undefined);
}

export async function findProfileById(userId: string): Promise<UserProfile | null> {
  const safeUid = userId.trim();
  if (!safeUid || safeUid.includes("/")) return null;
  return getUserProfile(safeUid);
}

export async function findProfileByUsername(value: string): Promise<UserProfile | null> {
  const username = normalizeUsername(value).replace(/^@/, "");
  if (usernameValidationError(username)) return null;
  const db = requireFirestore();
  const reservation = await getDoc(doc(db, "usernames", username));
  if (!reservation.exists()) return null;
  const uid = reservation.data().uid;
  if (typeof uid !== "string" || !uid || uid.includes("/")) return null;
  const profile = await getUserProfile(uid);
  return profile?.accountStatus === "pendingDeletion" || profile?.accountStatus === "deleted" ? null : profile;
}

export type StartChatErrorCode =
  | "invalid_username"
  | "username_not_found"
  | "self_chat"
  | "account_unavailable"
  | "onboarding_incomplete"
  | "not_authorised"
  | "server_error";

export class StartChatError extends Error {
  readonly caduxCode: StartChatErrorCode;

  constructor(caduxCode: StartChatErrorCode, message: string) {
    super(message);
    this.name = "StartChatError";
    this.caduxCode = caduxCode;
  }
}

function isPermissionDenied(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && String(error.code).includes("permission-denied");
}

function isAccountActive(profile: UserProfile | null): boolean {
  return profile !== null && (!profile.accountStatus || profile.accountStatus === "active");
}

async function resolveDirectPeer(currentUserId: string, otherUsername: string): Promise<string> {
  if (!currentUserId || currentUserId.includes("/")) {
    throw new StartChatError("not_authorised", "You are not authorised to perform this action.");
  }

  // Check the caller's onboarding before resolving any other account. The
  // profile read is protected by Firestore Rules and acts as a backend check.
  let currentProfile: UserProfile | null;
  try {
    currentProfile = await findProfileById(currentUserId);
  } catch (error) {
    if (isPermissionDenied(error)) {
      throw new StartChatError("onboarding_incomplete", "Complete your onboarding first.");
    }
    throw error;
  }
  if (!isAccountActive(currentProfile)) {
    throw new StartChatError(
      currentProfile ? "account_unavailable" : "onboarding_incomplete",
      currentProfile ? "This account is unavailable." : "Complete your onboarding first.",
    );
  }

  const username = normalizeUsername(otherUsername).replace(/^@/, "");

  // Step B: validate and resolve the username through the dedicated lookup
  // collection, never by querying profiles or exposing an email address.
  if (usernameValidationError(username)) {
    throw new StartChatError(
      "invalid_username",
      "Enter a valid Cadux username (3-20 characters, letters, numbers, _ or @, starting and ending with a letter or number).",
    );
  }
  const db = requireFirestore();
  const reservation = await getDoc(doc(db, "usernames", username));
  if (!reservation.exists()) {
    throw new StartChatError("username_not_found", "Username not found. That user is not registered with Cadux.");
  }
  const peerUid = reservation.data().uid;
  if (typeof peerUid !== "string" || !peerUid || peerUid.includes("/")) {
    throw new StartChatError("account_unavailable", "This account is unavailable.");
  }
  if (peerUid === currentUserId) {
    throw new StartChatError("self_chat", "You cannot start a chat with yourself.");
  }

  const peerProfile = await findProfileById(peerUid);
  if (!isAccountActive(peerProfile)) {
    throw new StartChatError("account_unavailable", "This account is unavailable.");
  }

  return peerUid;
}

export async function checkDirectUsername(currentUserId: string, otherUsername: string): Promise<StartChatErrorCode | "found"> {
  try {
    await resolveDirectPeer(currentUserId, otherUsername);
    return "found";
  } catch (error) {
    if (error instanceof StartChatError) return error.caduxCode;
    if (isPermissionDenied(error)) return "not_authorised";
    throw error;
  }
}

export async function createDirectConversation(currentUserId: string, otherUsername: string): Promise<string> {
  const db = requireFirestore();
  const peerUid = await resolveDirectPeer(currentUserId, otherUsername);

  const ids = [currentUserId, peerUid].sort();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ids.join(":")));
  const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const conversationId = `dm_${key}`;
  const reference = doc(db, "conversations", conversationId);

  // Atomic create-if-absent on the deterministic id: repeated clicks and
  // simultaneous requests from both users converge on one conversation.
  try {
    return await runTransaction(db, async (transaction) => {
      const existing = await transaction.get(reference);
      if (existing.exists()) {
        const existingConversation = existing.data() as Conversation;
        const memberIds = existingConversation.memberIds;
        if (existingConversation.kind !== "direct" || !Array.isArray(memberIds)
          || memberIds.length !== 2 || !memberIds.includes(currentUserId) || !memberIds.includes(peerUid)) {
          throw new StartChatError("not_authorised", "You are not authorised to perform this action.");
        }
        return conversationId;
      }
      transaction.set(reference, {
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
    });
  } catch (error) {
    if (error instanceof StartChatError) throw error;
    if (isPermissionDenied(error)) {
      throw new StartChatError("not_authorised", "You are not authorised to perform this action.");
    }
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code.includes("unavailable") || code.includes("network-request-failed") || code.includes("deadline-exceeded")) {
      throw new StartChatError("server_error", "A temporary server error occurred. Please try again.");
    }
    throw error;
  }
}
export async function createGroupConversation(currentUserId: string, title: string, usernames: string[]): Promise<string> {
  const db = requireFirestore();
  const resolvedMembers = await Promise.all(usernames.map(async (username) => {
    const normalized = normalizeUsername(username).replace(/^@/, "");
    if (usernameValidationError(normalized)) throw new Error(`“${username}” is not a valid Cadux username.`);
    const reservation = await getDoc(doc(db, "usernames", normalized));
    if (!reservation.exists()) throw new Error(`No Cadux account uses “${username}”.`);
    const uid = reservation.data().uid;
    if (typeof uid !== "string" || !uid || uid.includes("/")) throw new Error("A Cadux username reservation is invalid.");
    return uid;
  }));
  const members = Array.from(new Set([currentUserId, ...resolvedMembers]));
  if (members.length < 2 || members.length > 7) throw new Error("A group needs 2 to 7 distinct members, including you.");
  if (members.some((id) => id.includes("/"))) throw new Error("One of the user IDs is invalid.");
  const otherUsers = members.filter((id) => id !== currentUserId);
  const profiles = await Promise.all(otherUsers.map(findProfileById));
  if (profiles.some((profile) => !isAccountActive(profile))) throw new Error("A group member was not found or is not eligible to use Cadux.");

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
    limit(50),
  );
  return subscribeWithReconnect((onReconnectError) => onSnapshot(conversationsQuery, (snapshot) => {
    // Use only the automatic memberIds array index. A composite index for
    // updatedAt may not have been deployed to the production Firebase project.
    const items = snapshot.docs.map((item) => ({ id: item.id, ...item.data() as Conversation }));
    items.sort((left, right) => {
      const updatedDifference = (right.updatedAt?.toMillis?.() ?? 0) - (left.updatedAt?.toMillis?.() ?? 0);
      return updatedDifference || left.id.localeCompare(right.id);
    });
    onValue(items);
  }, onReconnectError), onError, "subscribeConversations");
}

export function subscribeMessages(
  conversationId: string,
  disappearingAfterSeconds: number,
  onValue: (messages: ChatMessage[]) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  if (disappearingAfterSeconds > 0) {
    onError(new Error("Disappearing-message history is unavailable until an expiry-aware trusted message reader is deployed."));
    return () => undefined;
  }
  const db = requireFirestore();
  const base = collection(db, "conversations", conversationId, "messages");
  // Keep this to a single-field filter so message history also works when a
  // composite index release has not been deployed. Sort after receiving the
  // bounded snapshot.
  const permanentQuery = query(base, where("neverExpires", "==", true), limit(100));

  return subscribeWithReconnect((onReconnectError) => {
    const messages = new Map<string, ChatMessage>();
    return onSnapshot(permanentQuery, (snapshot) => {
      for (const [id, message] of messages) if (message.neverExpires) messages.delete(id);
      snapshot.docs.forEach((item) => messages.set(item.id, { id: item.id, ...item.data({ serverTimestamps: "estimate" }) as Omit<ChatMessage, "id"> }));
      onValue(Array.from(messages.values()).sort((left, right) =>
        (left.createdAt?.toMillis?.() ?? 0) - (right.createdAt?.toMillis?.() ?? 0)));
    }, onReconnectError);
  }, onError, "subscribeMessages");
}

export interface ConversationViewState {
  lastReadMessageId: string | null;
  lastReadAt: Timestamp | null;
  muted: boolean;
  nicknames: Record<string, string>;
  hiddenMessageIds: string[];
}

export function subscribeConversationViewStates(
  conversationIds: string[],
  userId: string,
  onValue: (states: Record<string, ConversationViewState>) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const db = requireFirestore();
  const states = new Map<string, ConversationViewState>();
  const publish = (conversationId: string, patch: Partial<ConversationViewState>) => {
    const current = states.get(conversationId) ?? { lastReadMessageId: null, lastReadAt: null, muted: false, nicknames: {}, hiddenMessageIds: [] };
    states.set(conversationId, { ...current, ...patch });
    onValue(Object.fromEntries(states));
  };
  const unsubs = conversationIds.map((conversationId) => {
    const memberState = doc(db, "conversations", conversationId, "memberState", userId);
    const stateUnsubscribe = subscribeWithReconnect(
      (onReconnectError) => onSnapshot(memberState, (snapshot) => {
        const value = snapshot.exists() ? snapshot.data() as ConversationMemberState : null;
        publish(conversationId, {
          lastReadMessageId: value?.lastReadMessageId ?? null,
          lastReadAt: value?.lastReadAt ?? null,
          muted: value?.muted === true,
        });
      }, onReconnectError),
      onError,
      "memberState",
    );
    const nicknamesQuery = query(
      collection(db, "conversations", conversationId, "memberState", userId, "nicknames"),
      where("userId", "==", userId),
      limit(20),
    );
    const nicknameUnsubscribe = subscribeWithReconnect(
      (onReconnectError) => onSnapshot(nicknamesQuery, (snapshot) => {
        publish(conversationId, {
          nicknames: Object.fromEntries(snapshot.docs.map((item) => [item.id, String(item.data().nickname ?? "")])),
        });
      }, onReconnectError),
      onError,
      "nicknames",
    );
    const hiddenQuery = query(
      collection(db, "conversations", conversationId, "memberState", userId, "hiddenMessages"),
      where("userId", "==", userId),
    );
    const hiddenUnsubscribe = subscribeWithReconnect(
      (onReconnectError) => onSnapshot(hiddenQuery, (snapshot) => {
        publish(conversationId, { hiddenMessageIds: snapshot.docs.map((item) => item.id) });
      }, onReconnectError),
      onError,
      "hiddenMessages",
    );
    return [stateUnsubscribe, nicknameUnsubscribe, hiddenUnsubscribe];
  }).flat();
  return () => unsubs.forEach((unsubscribe) => unsubscribe());
}

export function subscribeHiddenMessageIds(
  conversationId: string,
  userId: string,
  onValue: (messageIds: Set<string>) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const hiddenMessages = query(
    collection(requireFirestore(), "conversations", conversationId, "memberState", userId, "hiddenMessages"),
    where("userId", "==", userId),
  );
  return onSnapshot(hiddenMessages, (snapshot) => onValue(new Set(snapshot.docs.map((item) => item.id))), onError);
}

export async function markConversationRead(conversationId: string, userId: string, messageId: string): Promise<boolean> {
  if (!conversationId || conversationId.includes("/") || !userId || userId.includes("/") || !messageId || messageId.includes("/")) {
    throw new Error("A valid conversation, account, and message are required to update read state.");
  }
  const db = requireFirestore();
  const reference = doc(db, "conversations", conversationId, "memberState", userId);
  const receiptReference = doc(db, "conversations", conversationId, "readReceipts", userId);
  return runTransaction(db, async (transaction) => {
    const [existing, existingReceipt] = await Promise.all([
      transaction.get(reference),
      transaction.get(receiptReference),
    ]);
    if (
      existing.exists()
      && existing.data().lastReadMessageId === messageId
      && existingReceipt.exists()
      && existingReceipt.data().lastReadMessageId === messageId
    ) return false;
    const memberPayload: Record<string, unknown> = {
      userId,
      conversationId,
      lastReadMessageId: messageId,
      lastReadAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (existing.exists() && typeof existing.data().muted === "boolean") {
      memberPayload.muted = existing.data().muted;
    }
    const receiptPayload = {
      userId,
      conversationId,
      lastReadMessageId: messageId,
      lastReadAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    transaction.set(reference, memberPayload);
    transaction.set(receiptReference, receiptPayload);
    return true;
  });
}

export async function saveConversationMuteState(conversationId: string, userId: string, muted: boolean): Promise<void> {
  if (!conversationId || conversationId.includes("/") || !userId || userId.includes("/")) {
    throw new Error("A valid conversation and account are required to update notification preferences.");
  }
  const db = requireFirestore();
  const reference = doc(db, "conversations", conversationId, "memberState", userId);
  await runTransaction(db, async (transaction) => {
    const existing = await transaction.get(reference);
    if (existing.exists()) {
      transaction.update(reference, {
        muted,
        updatedAt: serverTimestamp(),
      });
    } else {
      transaction.set(reference, {
        userId,
        conversationId,
        lastReadMessageId: null,
        lastReadAt: null,
        muted,
        updatedAt: serverTimestamp(),
      });
    }
  });
}

export function subscribeConversationReadReceipts(
  conversationId: string,
  onValue: (receipts: Record<string, ConversationReadReceipt>) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  const receiptsQuery = query(
    collection(requireFirestore(), "conversations", conversationId, "readReceipts"),
    limit(50),
  );
  return subscribeWithReconnect(
    (onReconnectError) => onSnapshot(receiptsQuery, (snapshot) => {
      onValue(Object.fromEntries(snapshot.docs.map((item) => [item.id, item.data() as ConversationReadReceipt])));
    }, onReconnectError),
    onError,
    "subscribeConversationReadReceipts",
  );
}

export async function saveConversationNickname(
  conversationId: string,
  userId: string,
  otherUserId: string,
  value: string,
): Promise<void> {
  const nickname = value.trim();
  if (!nickname) throw new Error("Enter a nickname or use Remove nickname to clear it.");
  if (nickname.length > 100) throw new Error("Nicknames must be 100 characters or fewer.");
  if (!conversationId || conversationId.includes("/") || !userId || userId.includes("/")
    || !otherUserId || otherUserId.includes("/") || otherUserId === userId) {
    throw new Error("Choose another member in this conversation.");
  }
  const reference = doc(requireFirestore(), "conversations", conversationId, "memberState", userId, "nicknames", otherUserId);
  await setDoc(reference, { userId, conversationId, otherUserId, nickname, updatedAt: serverTimestamp() });
}

export async function removeConversationNickname(conversationId: string, userId: string, otherUserId: string): Promise<void> {
  await deleteDoc(doc(requireFirestore(), "conversations", conversationId, "memberState", userId, "nicknames", otherUserId));
}

export async function hideMessageForMe(conversationId: string, userId: string, messageId: string): Promise<boolean> {
  if (!conversationId || conversationId.includes("/") || !userId || userId.includes("/") || !messageId || messageId.includes("/")) {
    throw new Error("A valid conversation, account, and message are required.");
  }
  const db = requireFirestore();
  const reference = doc(db, "conversations", conversationId, "memberState", userId, "hiddenMessages", messageId);
  return runTransaction(db, async (transaction) => {
    const existing = await transaction.get(reference);
    if (existing.exists()) return false;
    transaction.set(reference, {
      userId,
      conversationId,
      messageId,
      hiddenAt: serverTimestamp(),
    });
    return true;
  });
}

export async function sendMessage(
  conversationId: string,
  userId: string,
  text: string,
  replyTo?: MessageReplyMetadata | null,
): Promise<void> {
  const content = text.trim();
  if (!content || content.length > 4000) throw new Error("Messages must contain 1 to 4,000 characters.");
  const db = requireFirestore();
  const conversationRef = doc(db, "conversations", conversationId);
  const conversation = await runWithConnectionRecovery(() => getDoc(conversationRef), {
    stage: "firestore-sync",
    maxAttempts: 2,
    timeoutMs: 7000,
  });
  if (!conversation.exists()) throw new Error("Conversation not found.");
  const durationSeconds = Number(conversation.data().disappearingAfterSeconds ?? 0);
  const neverExpires = durationSeconds === 0;
  const messageRef = doc(collection(db, "conversations", conversationId, "messages"));
  const messagePayload: Record<string, unknown> = {
    senderId: userId,
    text: content,
    createdAt: serverTimestamp(),
    neverExpires,
    expiresAt: neverExpires ? null : Timestamp.fromMillis(Date.now() + durationSeconds * 1000),
  };
  if (replyTo?.messageId && !replyTo.messageId.includes("/")) {
    const cleanPreview = (replyTo.textPreview ?? "").trim().slice(0, 220);
    const cleanSenderName = (replyTo.senderName ?? "").trim().slice(0, 80);
    messagePayload.parentMessageId = replyTo.messageId;
    messagePayload.replyTo = {
      messageId: replyTo.messageId,
      senderId: replyTo.senderId,
      senderName: cleanSenderName || "Member",
      textPreview: cleanPreview,
    };
  }
  const batch = writeBatch(db);
  batch.set(messageRef, messagePayload);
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
    if (message.createdAt && conversation.lastMessageAt?.isEqual(message.createdAt) && conversation.lastMessageSenderId === message.senderId) {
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

export interface NoteConnectionInput {
  peerId: string;
  conversationId: string;
}

export function collectGroupNoteConnections(
  userId: string,
  conversations: Array<Conversation & { id: string }>,
): NoteConnectionInput[] {
  const byPeer = new Map<string, NoteConnectionInput>();
  for (const conversation of conversations) {
    if (conversation.kind !== "group" || !conversation.id) continue;
    for (const memberId of conversation.memberIds) {
      if (!memberId || memberId === userId || memberId.includes("/") || byPeer.has(memberId)) continue;
      byPeer.set(memberId, { peerId: memberId, conversationId: conversation.id });
    }
  }
  return Array.from(byPeer.values());
}

async function commitBatchOperations(
  operations: Array<(batch: ReturnType<typeof writeBatch>) => void>,
): Promise<void> {
  if (operations.length === 0) return;
  const db = requireFirestore();
  const chunkSize = 450;
  for (let index = 0; index < operations.length; index += chunkSize) {
    const batch = writeBatch(db);
    for (const apply of operations.slice(index, index + chunkSize)) {
      apply(batch);
    }
    await batch.commit();
  }
}

export async function syncNoteConnections(
  userId: string,
  connections: NoteConnectionInput[],
): Promise<void> {
  if (!userId || userId.includes("/")) throw new Error("Invalid user id.");
  const db = requireFirestore();
  const desired = new Map<string, string>();
  for (const item of connections) {
    if (!item.peerId || item.peerId === userId || item.peerId.includes("/")) continue;
    if (!item.conversationId || item.conversationId.includes("/")) continue;
    if (!desired.has(item.peerId)) desired.set(item.peerId, item.conversationId);
  }

  const connectionsCol = collection(db, "notes", userId, "connections");
  const existingSnapshot = await getDocs(connectionsCol);
  const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  const existingMap = new Map<string, string>();

  existingSnapshot.forEach((docSnap) => {
    const convId = typeof docSnap.data().conversationId === "string" ? docSnap.data().conversationId : "";
    existingMap.set(docSnap.id, convId);
    if (!desired.has(docSnap.id)) {
      ops.push((batch) => batch.delete(docSnap.ref));
    }
  });

  desired.forEach((conversationId, peerId) => {
    if (existingMap.get(peerId) !== conversationId) {
      const ref = doc(db, "notes", userId, "connections", peerId);
      ops.push((batch) => batch.set(ref, {
        authorId: userId,
        viewerId: peerId,
        conversationId,
        updatedAt: serverTimestamp(),
      }));
    }
  });

  await commitBatchOperations(ops);
}

export async function publishNote(
  userId: string,
  text: string,
  color: NoteColorId,
  groupConnections: NoteConnectionInput[] = [],
): Promise<void> {
  if (!userId || userId.includes("/")) throw new Error("Invalid user id.");
  if (!isNoteColorId(color)) throw new Error("Choose a valid note color.");
  const validationError = noteValidationError(text);
  if (validationError) throw new Error(validationError);

  const db = requireFirestore();
  const content = normalizeNoteText(text);
  const noteRef = doc(db, "notes", userId);

  await runTransaction(db, async (transaction) => {
    const existing = await transaction.get(noteRef);
    if (!existing.exists()) {
      transaction.set(noteRef, {
        id: userId,
        userId,
        text: content,
        color,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      transaction.update(noteRef, {
        text: content,
        color,
        updatedAt: serverTimestamp(),
      });
    }
  });

  await syncNoteConnections(userId, groupConnections);
}

export async function deleteNote(userId: string): Promise<void> {
  if (!userId || userId.includes("/")) throw new Error("Invalid user id.");
  const db = requireFirestore();
  const connectionsSnap = await getDocs(collection(db, "notes", userId, "connections"));
  const refsToDelete: DocumentReference[] = connectionsSnap.docs.map((item) => item.ref);
  refsToDelete.push(doc(db, "notes", userId));
  await commitBatchOperations(
    refsToDelete.map((ref) => (batch) => batch.delete(ref)),
  );
}

function parseUserNote(id: string, raw: Record<string, unknown> | undefined): UserNote | null {
  if (!raw || typeof raw.text !== "string" || !raw.text.trim()) return null;
  const userId = typeof raw.userId === "string" && raw.userId ? raw.userId : id;
  return {
    id,
    userId,
    text: raw.text,
    color: isNoteColorId(raw.color) ? raw.color : DEFAULT_NOTE_COLOR,
    createdAt: raw.createdAt as UserNote["createdAt"],
    updatedAt: raw.updatedAt as UserNote["updatedAt"],
  };
}

export function subscribeConnectedNotes(
  currentUserId: string,
  conversations: Array<Conversation & { id: string }>,
  onValue: (notes: Record<string, UserNote>) => void,
  onError: (error: Error) => void,
): Unsubscribe {
  if (!currentUserId || currentUserId.includes("/")) {
    onValue({});
    return () => undefined;
  }

  const db = requireFirestore();
  const dmPeerIds = new Set<string>();
  const allPeerIds = new Set<string>();
  for (const conversation of conversations) {
    for (const memberId of conversation.memberIds) {
      if (!memberId || memberId === currentUserId || memberId.includes("/")) continue;
      allPeerIds.add(memberId);
      if (conversation.kind === "direct") dmPeerIds.add(memberId);
    }
  }
  const groupOnlyPeerIds = new Set(Array.from(allPeerIds).filter((id) => !dmPeerIds.has(id)));

  const notes: Record<string, UserNote> = {};
  const peerUnsubs = new Map<string, Unsubscribe>();
  let cancelled = false;

  const emit = () => {
    if (!cancelled) onValue({ ...notes });
  };

  const watchNoteDoc = (targetUid: string) => {
    if (peerUnsubs.has(targetUid)) return;
    const unsub = onSnapshot(
      doc(db, "notes", targetUid),
      (snapshot) => {
        if (snapshot.exists()) {
          const parsed = parseUserNote(snapshot.id, snapshot.data() as Record<string, unknown>);
          if (parsed) notes[targetUid] = parsed;
          else delete notes[targetUid];
        } else {
          delete notes[targetUid];
        }
        emit();
      },
      (error) => {
        // Ignore transient permission errors for peers whose connection ended or was deleted.
        if (isPermissionDenied(error)) {
          delete notes[targetUid];
          emit();
          return;
        }
        onError(error);
      },
    );
    peerUnsubs.set(targetUid, unsub);
  };

  const unwatchNoteDoc = (targetUid: string) => {
    const unsub = peerUnsubs.get(targetUid);
    if (unsub) {
      unsub();
      peerUnsubs.delete(targetUid);
    }
    if (targetUid in notes) {
      delete notes[targetUid];
      emit();
    }
  };

  watchNoteDoc(currentUserId);
  for (const dmUid of Array.from(dmPeerIds).sort()) {
    watchNoteDoc(dmUid);
  }

  let groupConnectionsUnsub: Unsubscribe | null = null;
  if (groupOnlyPeerIds.size > 0) {
    groupConnectionsUnsub = onSnapshot(
      query(collectionGroup(db, "connections"), where("viewerId", "==", currentUserId)),
      (snapshot) => {
        const activeGroupAuthors = new Set<string>();
        snapshot.forEach((docSnap) => {
          const authorId = typeof docSnap.data().authorId === "string" ? docSnap.data().authorId : "";
          if (authorId && groupOnlyPeerIds.has(authorId)) {
            activeGroupAuthors.add(authorId);
          }
        });
        for (const groupUid of groupOnlyPeerIds) {
          if (activeGroupAuthors.has(groupUid)) watchNoteDoc(groupUid);
          else unwatchNoteDoc(groupUid);
        }
      },
      (error) => {
        const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
        if (code.includes("failed-precondition") || isPermissionDenied(error)) return;
        onError(error);
      },
    );
  }

  return () => {
    cancelled = true;
    groupConnectionsUnsub?.();
    for (const unsub of peerUnsubs.values()) unsub();
    peerUnsubs.clear();
  };
}
