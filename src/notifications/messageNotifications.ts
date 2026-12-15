import type { Conversation } from "../domain/models";
import type { ConversationViewState } from "../firebase/firestore";
import { app, emulatorRequested } from "../firebase/client";
import { isAndroidNative, requestAndroidNotificationPermission } from "../native/android";

export interface NotificationPreferences {
  notificationsEnabled: boolean;
  inAppNotifications: boolean;
  showMessagePreview: boolean;
}

export interface NotificationDecisionInput {
  userId: string;
  conversation: Conversation & { id: string };
  viewState?: ConversationViewState;
  activeConversationId: string;
  visibilityState: DocumentVisibilityState;
  preferences: NotificationPreferences;
  notifiedMap: Record<string, string>;
  hasBaseline: boolean;
  localMuted: boolean;
}

export interface NotificationDecision {
  shouldSeedOnly: boolean;
  shouldMarkHandled: boolean;
  shouldNotify: boolean;
}

const DEFAULT_PREFERENCES: NotificationPreferences = {
  notificationsEnabled: true,
  inAppNotifications: true,
  showMessagePreview: true,
};

function prefsStorageKey(uid: string): string {
  return `cadux-notif-prefs-${uid}`;
}

function notifiedStorageKey(uid: string): string {
  return `cadux-notified-map-${uid}`;
}

export function muteStorageKey(uid: string, conversationId: string): string {
  return `cadux-muted-${uid}-${conversationId}`;
}

export function loadNotificationPreferences(uid: string): NotificationPreferences {
  try {
    const raw = localStorage.getItem(prefsStorageKey(uid));
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<NotificationPreferences>;
    return {
      notificationsEnabled: parsed.notificationsEnabled !== false,
      inAppNotifications: parsed.inAppNotifications !== false,
      showMessagePreview: parsed.showMessagePreview !== false,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function saveLocalNotificationPreferences(uid: string, prefs: NotificationPreferences): void {
  try {
    localStorage.setItem(prefsStorageKey(uid), JSON.stringify(prefs));
  } catch {
    // Ignore storage unavailability in restricted browser contexts.
  }
}

export function isLocallyMuted(uid: string, conversationId: string): boolean {
  try {
    return localStorage.getItem(muteStorageKey(uid, conversationId)) === "1";
  } catch {
    return false;
  }
}

export function saveLocalConversationMute(uid: string, conversationId: string, muted: boolean): void {
  try {
    if (muted) localStorage.setItem(muteStorageKey(uid, conversationId), "1");
    else localStorage.removeItem(muteStorageKey(uid, conversationId));
  } catch {
    // Ignore storage unavailability.
  }
}

export function listLocallyMutedConversations(uid: string): string[] {
  const prefix = `cadux-muted-${uid}-`;
  const mutedIds: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix) && localStorage.getItem(key) === "1") {
        const id = key.slice(prefix.length);
        if (id) mutedIds.push(id);
      }
    }
  } catch {
    // Ignore storage unavailability.
  }
  return mutedIds;
}

export function loadNotifiedMessageMap(uid: string): { seeded: boolean; map: Record<string, string> } {
  try {
    const raw = localStorage.getItem(notifiedStorageKey(uid));
    if (!raw) return { seeded: false, map: {} };
    const parsed = JSON.parse(raw) as { seeded?: boolean; map?: Record<string, string> };
    return {
      seeded: parsed.seeded === true,
      map: parsed.map && typeof parsed.map === "object" ? parsed.map : {},
    };
  } catch {
    return { seeded: false, map: {} };
  }
}

export function persistNotifiedMessageMap(uid: string, map: Record<string, string>): void {
  try {
    const entries = Object.entries(map).slice(-120);
    localStorage.setItem(notifiedStorageKey(uid), JSON.stringify({
      seeded: true,
      map: Object.fromEntries(entries),
    }));
  } catch {
    // Ignore storage unavailability.
  }
}

export function evaluateConversationNotification({
  userId,
  conversation,
  viewState,
  activeConversationId,
  visibilityState,
  preferences,
  notifiedMap,
  hasBaseline,
  localMuted,
}: NotificationDecisionInput): NotificationDecision {
  const messageId = conversation.lastMessageId;
  if (!messageId) {
    return { shouldSeedOnly: false, shouldMarkHandled: false, shouldNotify: false };
  }

  const incoming = Boolean(
    conversation.lastMessageSenderId
    && conversation.lastMessageSenderId !== userId
    && conversation.lastMessageSenderId !== "deleted-account"
    && conversation.lastMessageSenderId !== "system",
  );
  const previewText = conversation.lastMessageText?.trim() ?? "";

  if (!hasBaseline) {
    return { shouldSeedOnly: true, shouldMarkHandled: true, shouldNotify: false };
  }

  if (notifiedMap[conversation.id] === messageId) {
    return { shouldSeedOnly: false, shouldMarkHandled: false, shouldNotify: false };
  }

  if (!incoming || !previewText || previewText === "Message deleted") {
    return { shouldSeedOnly: false, shouldMarkHandled: true, shouldNotify: false };
  }

  if (viewState?.lastReadMessageId === messageId) {
    return { shouldSeedOnly: false, shouldMarkHandled: true, shouldNotify: false };
  }

  const viewingNow = visibilityState === "visible" && activeConversationId === conversation.id;
  const muted = localMuted || viewState?.muted === true;
  if (!preferences.notificationsEnabled || muted || viewingNow) {
    return { shouldSeedOnly: false, shouldMarkHandled: true, shouldNotify: false };
  }

  return { shouldSeedOnly: false, shouldMarkHandled: true, shouldNotify: true };
}

export function formatNotificationPreview(rawText: string, showPreview: boolean): string {
  if (!showPreview) return "New message";
  const cleaned = rawText.trim();
  if (!cleaned) return "New message";
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

export async function getSystemNotificationPermissionStatus(): Promise<"granted" | "denied" | "prompt" | "unsupported"> {
  if (isAndroidNative()) {
    const granted = await requestAndroidNotificationPermission();
    return granted ? "granted" : "denied";
  }
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  return "prompt";
}

export async function requestSystemNotificationPermission(): Promise<"granted" | "denied" | "prompt" | "unsupported"> {
  if (isAndroidNative()) {
    const granted = await requestAndroidNotificationPermission();
    return granted ? "granted" : "denied";
  }
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "granted") return "granted";
  try {
    const result = await Notification.requestPermission();
    return result === "default" ? "prompt" : result;
  } catch {
    return "denied";
  }
}

export async function obtainWebPushTokenIfConfigured(): Promise<string | null> {
  if (isAndroidNative() || emulatorRequested || !app) return null;
  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY?.trim();
  if (!vapidKey) return null;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return null;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;

  try {
    const { getMessaging, getToken, isSupported } = await import("firebase/messaging");
    if (!(await isSupported())) return null;
    const swUrl = `${import.meta.env.BASE_URL}firebase-messaging-sw.js`;
    const registration = await navigator.serviceWorker.register(swUrl);
    const messaging = getMessaging(app);
    const token = await getToken(messaging, {
      vapidKey,
      serviceWorkerRegistration: registration,
    });
    return token || null;
  } catch {
    return null;
  }
}
