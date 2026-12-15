import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { ThemeName } from "../domain/models";

export interface AndroidAppInfo {
  versionName: string;
  versionCode: number;
}

export interface AndroidUpdateInfo {
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseName: string;
  notes: string;
  htmlUrl: string;
  downloadUrl: string;
  assetName: string;
  assetSize: number;
}

export interface AndroidUpdateProgress {
  progress: number;
  bytesDownloaded: number;
  totalBytes: number;
}

interface CaduxAuthPlugin {
  signInWithGoogle(options: {
    apiKey: string;
    authDomain: string;
    projectId: string;
    appId: string;
    messagingSenderId: string;
    theme: ThemeName;
  }): Promise<{ idToken?: string; accessToken?: string }>;
}

interface CaduxNativePlugin {
  setSystemTheme(options: { theme: ThemeName }): Promise<void>;
}

interface CaduxUpdaterPlugin {
  getAppInfo(): Promise<AndroidAppInfo>;
  checkForUpdate(): Promise<AndroidUpdateInfo>;
  downloadAndInstall(options: { url: string }): Promise<{ status: "installer_opened" | "permission_requested" }>;
  addListener(eventName: "updateProgress", listenerFunc: (data: AndroidUpdateProgress) => void): Promise<PluginListenerHandle>;
}

interface CaduxNotificationsPlugin {
  requestPermission(): Promise<{ granted: boolean }>;
  showMessageNotification(options: {
    conversationId: string;
    senderName: string;
    conversationTitle: string;
    messageText: string;
    messageId?: string;
    isGroup?: boolean;
  }): Promise<void>;
  markLastNotifiedMessage(options: { conversationId: string; messageId: string }): Promise<void>;
  clearConversationNotification(options: { conversationId: string }): Promise<void>;
  syncBackgroundCredentials(options: {
    apiKey: string;
    projectId: string;
    uid: string;
    refreshToken: string;
  }): Promise<void>;
  syncNotificationPreferences(options: {
    notificationsEnabled: boolean;
    showMessagePreview: boolean;
    mutedConversationIds: string[];
  }): Promise<void>;
  clearBackgroundCredentials(): Promise<void>;
}

export interface AndroidCallMediaPermissions {
  audioGranted: boolean;
  videoGranted: boolean;
  granted: boolean;
}

export interface AndroidCallIntentPayload {
  callId: string;
  conversationId?: string;
  action?: "view" | "accept" | "reject";
}

interface CaduxCallsPlugin {
  ensureMediaPermissions(options: { video: boolean }): Promise<AndroidCallMediaPermissions>;
  setAudioRoute(options: { speaker: boolean; active: boolean }): Promise<{ speaker: boolean }>;
  showIncomingCallNotification(options: {
    callId: string;
    conversationId: string;
    callerName: string;
    callType: "audio" | "video";
  }): Promise<void>;
  clearCallNotification(options: { callId: string }): Promise<void>;
}

const CaduxAuth = registerPlugin<CaduxAuthPlugin>("CaduxAuth");
const CaduxNative = registerPlugin<CaduxNativePlugin>("CaduxNative");
const CaduxUpdater = registerPlugin<CaduxUpdaterPlugin>("CaduxUpdater");
const CaduxNotifications = registerPlugin<CaduxNotificationsPlugin>("CaduxNotifications");
const CaduxCalls = registerPlugin<CaduxCallsPlugin>("CaduxCalls");

declare global {
  interface Window {
    __caduxHandleBack?: () => boolean;
    __caduxPendingChatId?: string;
    __caduxPendingCallIntent?: AndroidCallIntentPayload;
  }
}

export function isAndroidNative(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
  } catch {
    return false;
  }
}

export function syncAndroidSystemTheme(theme: ThemeName): void {
  if (!isAndroidNative()) return;
  void CaduxNative.setSystemTheme({ theme }).catch(() => undefined);
}

export async function getAndroidAppInfo(): Promise<AndroidAppInfo | null> {
  if (!isAndroidNative()) return null;
  return CaduxUpdater.getAppInfo();
}

export async function checkAndroidUpdate(): Promise<AndroidUpdateInfo | null> {
  if (!isAndroidNative()) return null;
  return CaduxUpdater.checkForUpdate();
}

export async function downloadAndInstallAndroidUpdate(
  url: string,
  onProgress?: (progress: AndroidUpdateProgress) => void,
): Promise<"installer_opened" | "permission_requested"> {
  let listener: PluginListenerHandle | null = null;
  if (onProgress) {
    listener = await CaduxUpdater.addListener("updateProgress", onProgress);
  }
  try {
    const result = await CaduxUpdater.downloadAndInstall({ url });
    return result.status;
  } finally {
    if (listener) {
      await listener.remove().catch(() => undefined);
    }
  }
}

export async function signInWithAndroidBridge(config: {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  messagingSenderId: string;
}, theme: ThemeName): Promise<{ idToken?: string; accessToken?: string }> {
  try {
    return await CaduxAuth.signInWithGoogle({ ...config, theme });
  } catch (caught) {
    const code = typeof caught === "object" && caught !== null && "code" in caught ? String(caught.code) : "";
    const message = caught instanceof Error ? caught.message : String(caught ?? "");
    if (code.includes("popup-closed-by-user") || message.toLowerCase().includes("popup-closed-by-user") || message.toLowerCase().includes("cancelled")) {
      const cancelled = new Error("The Google sign-in window was closed before sign-in finished.") as Error & { code?: string };
      cancelled.code = "auth/popup-closed-by-user";
      throw cancelled;
    }
    throw caught;
  }
}

export function registerAndroidBackHandler(): void {
  if (typeof window === "undefined") return;
  window.__caduxHandleBack = () => {
    const callMinimize = document.querySelector<HTMLButtonElement>(".call-modal-backdrop .call-minimize-btn");
    if (callMinimize) {
      callMinimize.click();
      return true;
    }

    const detailsClose = document.querySelector<HTMLButtonElement>(".details-overlay .details-close");
    if (detailsClose) {
      detailsClose.click();
      return true;
    }

    const activeEmoji = document.querySelector<HTMLButtonElement>(".composer-smile.is-active");
    if (activeEmoji) {
      activeEmoji.click();
      return true;
    }

    const openCreate = document.querySelector<HTMLDetailsElement>(".conversation-create[open]");
    if (openCreate) {
      const closeBtn = openCreate.querySelector<HTMLButtonElement>(".conversation-create-close");
      if (closeBtn) closeBtn.click();
      else openCreate.open = false;
      return true;
    }

    const openPublicMenu = document.querySelector<HTMLButtonElement>(".public-menu-toggle[aria-expanded='true'], .menu-toggle[aria-expanded='true']");
    if (openPublicMenu) {
      openPublicMenu.click();
      return true;
    }

    const contextMenu = document.querySelector(".message-context-menu");
    if (contextMenu) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return true;
    }

    const backToChats = document.querySelector<HTMLButtonElement>(".chat-panel.has-selection .back-to-conversations");
    if (backToChats && window.getComputedStyle(backToChats).display !== "none") {
      backToChats.click();
      return true;
    }

    const path = window.location.pathname;
    if (path !== "/" && path !== "/app" && path !== "/app/chat" && path !== "/app/login" && window.history.length > 1) {
      window.history.back();
      return true;
    }

    return false;
  };
}

export async function requestAndroidNotificationPermission(): Promise<boolean> {
  if (!isAndroidNative()) return false;
  try {
    const result = await CaduxNotifications.requestPermission();
    return Boolean(result?.granted);
  } catch {
    return false;
  }
}

export async function showAndroidMessageNotification(options: {
  conversationId: string;
  senderName: string;
  conversationTitle: string;
  messageText: string;
  messageId?: string;
  isGroup?: boolean;
}): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxNotifications.showMessageNotification(options).catch(() => undefined);
}

export async function markAndroidLastNotifiedMessage(conversationId: string, messageId: string): Promise<void> {
  if (!isAndroidNative() || !conversationId || !messageId) return;
  await CaduxNotifications.markLastNotifiedMessage({ conversationId, messageId }).catch(() => undefined);
}

export async function clearAndroidConversationNotification(conversationId: string): Promise<void> {
  if (!isAndroidNative() || !conversationId) return;
  await CaduxNotifications.clearConversationNotification({ conversationId }).catch(() => undefined);
}

export async function syncAndroidBackgroundCredentials(options: {
  apiKey: string;
  projectId: string;
  uid: string;
  refreshToken: string;
}): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxNotifications.syncBackgroundCredentials(options).catch(() => undefined);
}

export async function syncAndroidNotificationPreferences(options: {
  notificationsEnabled: boolean;
  showMessagePreview: boolean;
  mutedConversationIds: string[];
}): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxNotifications.syncNotificationPreferences?.(options).catch(() => undefined);
}

export async function clearAndroidBackgroundCredentials(): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxNotifications.clearBackgroundCredentials().catch(() => undefined);
}

export async function ensureAndroidCallMediaPermissions(video: boolean): Promise<AndroidCallMediaPermissions> {
  if (!isAndroidNative()) {
    return { audioGranted: true, videoGranted: true, granted: true };
  }
  return CaduxCalls.ensureMediaPermissions({ video });
}

export async function setAndroidCallAudioRoute(speaker: boolean, active = true): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxCalls.setAudioRoute({ speaker, active }).catch(() => undefined);
}

export async function showAndroidIncomingCallNotification(options: {
  callId: string;
  conversationId: string;
  callerName: string;
  callType: "audio" | "video";
}): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxCalls.showIncomingCallNotification(options).catch(() => undefined);
}

export async function clearAndroidIncomingCallNotification(callId: string): Promise<void> {
  if (!isAndroidNative() || !callId) return;
  await CaduxCalls.clearCallNotification({ callId }).catch(() => undefined);
}
