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
    emulatorFirestoreOrigin?: string;
    emulatorAuthOrigin?: string;
    idToken?: string;
    pushWorkerUrl?: string;
  }): Promise<void>;
  registerFcmToken(): Promise<{ available: boolean; token?: string; previousToken?: string; reason?: string }>;
  getCachedFcmToken(): Promise<{ token: string }>;
  openNotificationSettings(): Promise<void>;
  syncNotificationPreferences(options: {
    notificationsEnabled: boolean;
    showMessagePreview: boolean;
    mutedConversationIds: string[];
  }): Promise<void>;
  clearBackgroundCredentials(): Promise<void>;
  addListener(
    eventName: "fcmTokenRefreshed",
    listenerFunc: (data: { token: string; previousToken?: string }) => void,
  ): Promise<PluginListenerHandle>;
}

export interface AndroidCallMediaPermissions {
  audioGranted: boolean;
  videoGranted: boolean;
  granted: boolean;
}

export interface AndroidCallIntentPayload {
  callId: string;
  conversationId?: string;
  action?: "view" | "accept" | "reject" | "message";
}

export interface AndroidIncomingCallPermissionStatus {
  notificationsGranted: boolean;
  canUseFullScreenIntent: boolean;
  needsFullScreenPermission: boolean;
  callChannelAlertable?: boolean;
  ringerMode?: "normal" | "vibrate" | "silent";
  ringVolumeZero?: boolean;
}

export type AndroidAudioRouteKind = "earpiece" | "speaker" | "bluetooth" | "wired" | "system";

export interface AndroidAudioRouteOption {
  id: string;
  kind: AndroidAudioRouteKind;
  label: string;
}

export interface AndroidAudioRouteState {
  active: boolean;
  selectedRoute: AndroidAudioRouteKind;
  speaker: boolean;
  availableRoutes: AndroidAudioRouteOption[];
  bluetoothPermissionGranted?: boolean;
}

export interface AndroidActiveCallActionPayload {
  callId: string;
  conversationId?: string;
  action: "toggleMute" | "end" | "focus";
}

export interface AndroidBackgroundCallLifecyclePayload {
  backgrounded: boolean;
  inPip: boolean;
  cameraAllowed: boolean;
}

export interface AndroidCallServiceOutcome {
  running: boolean;
  detail?: string;
}

interface CaduxCallsPlugin {
  getBackgroundOperationStatus(): Promise<{ supported: boolean; unrestricted: boolean }>;
  openBackgroundOperationSettings(): Promise<void>;
  ensureMediaPermissions(options: { video: boolean }): Promise<AndroidCallMediaPermissions>;
  requestBluetoothPermission(): Promise<{ granted: boolean }>;
  getAudioRouteState(): Promise<AndroidAudioRouteState>;
  setAudioRoute(options: {
    speaker?: boolean;
    route?: AndroidAudioRouteKind | "auto";
    callType?: "audio" | "video";
    active: boolean;
  }): Promise<AndroidAudioRouteState>;
  showIncomingCallNotification(options: {
    callId: string;
    conversationId: string;
    callerName: string;
    callerAvatarEmoji?: string;
    callerAvatarUrl?: string;
    callType: "audio" | "video";
    expiresAtMs?: number;
  }): Promise<void>;
  clearCallNotification(options: { callId: string }): Promise<void>;
  consumePendingCallAction(): Promise<{ pending: AndroidCallIntentPayload | null }>;
  finishCallOnlyScreen(): Promise<void>;
  getIncomingCallPermissionStatus(): Promise<AndroidIncomingCallPermissionStatus>;
  openFullScreenIntentSettings(): Promise<void>;
  startOrUpdateActiveCallService(options: {
    callId: string;
    conversationId?: string;
    peerName: string;
    callType: "audio" | "video";
    connected: boolean;
    connectedAtMs?: number;
    micMuted: boolean;
    cameraEnabled: boolean;
    statusLabel?: string;
  }): Promise<AndroidCallServiceOutcome>;
  stopActiveCallService(options?: { callId?: string }): Promise<{ stopped: boolean }>;
  setVideoPipEligible(options: { eligible: boolean }): Promise<{ supported: boolean; eligible: boolean }>;
  enterPictureInPicture(): Promise<{ supported: boolean; entered: boolean }>;
  addListener(eventName: "callAction", listenerFunc: (data: AndroidCallIntentPayload) => void): Promise<PluginListenerHandle>;
  addListener(eventName: "audioRouteChanged", listenerFunc: (data: AndroidAudioRouteState) => void): Promise<PluginListenerHandle>;
  addListener(eventName: "activeCallAction", listenerFunc: (data: AndroidActiveCallActionPayload) => void): Promise<PluginListenerHandle>;
  addListener(eventName: "pipModeChanged", listenerFunc: (data: { inPip: boolean }) => void): Promise<PluginListenerHandle>;
  addListener(eventName: "backgroundLifecycle", listenerFunc: (data: AndroidBackgroundCallLifecyclePayload) => void): Promise<PluginListenerHandle>;
}

export interface AndroidDriveStatusResult {
  connected: boolean;
  accessToken?: string;
  expiresAtMs?: number;
  accountEmail?: string;
  accountName?: string;
  needsReauth?: boolean;
}

interface CaduxDrivePlugin {
  connectGoogleDrive(options: {
    clientId: string;
    scope: string;
    theme: ThemeName;
    caduxUid: string;
  }): Promise<AndroidDriveStatusResult>;
  getGoogleDriveStatus(options: {
    clientId?: string;
    caduxUid: string;
  }): Promise<AndroidDriveStatusResult>;
  disconnectGoogleDrive(options: { caduxUid: string }): Promise<void>;
  syncBackupSchedule(options: {
    enabled: boolean;
    nextRunAtMs: number | null;
    frequency: string;
    hour: number;
    minute: number;
    weekday: number;
    dayOfMonth: number;
    month: number;
    timezone: string;
    autoArchiveEnabled: boolean;
    caduxUid: string;
  }): Promise<void>;
}

export interface AndroidPickedMediaFile {
  cancelled?: boolean;
  tempKey?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  filePath?: string;
  width?: number;
  height?: number;
  durationMs?: number;
}

export interface AndroidLocalMediaInfo {
  exists: boolean;
  filePath?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  mediaCategory?: string;
}

export interface AndroidMediaTransferProgress {
  transferId: string;
  bytesTransferred: number;
  totalBytes: number;
}

interface CaduxMediaPlugin {
  pickMedia(options: { category: "all" | "image" | "video" | "audio" | "document" }): Promise<AndroidPickedMediaFile>;
  saveUploadedTempToLocalStore(options: {
    uid: string;
    conversationId: string;
    mediaId: string;
    tempKey: string;
    fileName: string;
    mimeType: string;
    mediaCategory: string;
    sha256: string;
  }): Promise<{ filePath: string; sizeBytes: number }>;
  saveBase64ToLocalStore(options: {
    uid: string;
    conversationId: string;
    mediaId: string;
    base64Data: string;
    fileName: string;
    mimeType: string;
    mediaCategory: string;
    sha256: string;
  }): Promise<{ filePath: string; sizeBytes: number }>;
  getLocalMediaInfo(options: { uid: string; conversationId: string; mediaId: string }): Promise<AndroidLocalMediaInfo>;
  listLocalMedia(options: { uid: string }): Promise<{
    entries: Array<{
      uid: string;
      conversationId: string;
      mediaId: string;
      filePath: string;
      fileName: string;
      mimeType: string;
      mediaCategory: string;
      sizeBytes: number;
      sha256: string;
      savedAtMs: number;
    }>;
  }>;
  uploadPresignedPart(options: {
    transferId: string;
    tempKey: string;
    url: string;
    offset: number;
    length: number;
    headers?: Record<string, string>;
  }): Promise<{ eTag: string; status: number }>;
  downloadPresignedToLocal(options: {
    transferId: string;
    uid: string;
    conversationId: string;
    mediaId: string;
    url: string;
    expectedSha256: string;
    expectedSizeBytes: number;
    fileName: string;
    mimeType: string;
    mediaCategory: string;
  }): Promise<{ filePath: string; sizeBytes: number }>;
  cancelTransfer(options: { transferId: string }): Promise<void>;
  openMediaExternally(options: {
    uid: string;
    conversationId: string;
    mediaId: string;
    fileName: string;
    mimeType: string;
  }): Promise<void>;
  saveMediaToDownloads(options: {
    uid: string;
    conversationId: string;
    mediaId: string;
    fileName: string;
    mimeType: string;
  }): Promise<{ saved: boolean }>;
  deleteLocalMedia(options: { uid: string; conversationId: string; mediaId: string }): Promise<void>;
  syncMediaWorkerConfig(options: {
    mediaWorkerUrl: string;
    firebaseProjectId: string;
    uid: string;
    deviceId: string;
  }): Promise<void>;
  enqueueBackgroundMediaSync(options?: { conversationId?: string; mediaId?: string }): Promise<void>;
  addListener(
    eventName: "mediaTransferProgress",
    listenerFunc: (data: AndroidMediaTransferProgress) => void,
  ): Promise<PluginListenerHandle>;
}

const CaduxAuth = registerPlugin<CaduxAuthPlugin>("CaduxAuth");
const CaduxNative = registerPlugin<CaduxNativePlugin>("CaduxNative");
const CaduxUpdater = registerPlugin<CaduxUpdaterPlugin>("CaduxUpdater");
const CaduxNotifications = registerPlugin<CaduxNotificationsPlugin>("CaduxNotifications");
const CaduxCalls = registerPlugin<CaduxCallsPlugin>("CaduxCalls");
const CaduxDrive = registerPlugin<CaduxDrivePlugin>("CaduxDrive");
const CaduxMedia = registerPlugin<CaduxMediaPlugin>("CaduxMedia");

declare global {
  interface Window {
    __caduxHandleBack?: () => boolean;
    __caduxPendingChatId?: string;
    __caduxFocusComposerChatId?: string;
    __caduxPendingCallIntent?: AndroidCallIntentPayload;
    __caduxCallLockScreenOnly?: boolean;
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
  emulatorFirestoreOrigin?: string;
  emulatorAuthOrigin?: string;
  idToken?: string;
  pushWorkerUrl?: string;
}): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxNotifications.syncBackgroundCredentials(options).catch(() => undefined);
}

export async function registerAndroidFcmToken(): Promise<{ available: boolean; token?: string; previousToken?: string; reason?: string }> {
  if (!isAndroidNative() || typeof CaduxNotifications.registerFcmToken !== "function") {
    return { available: false, reason: "not-android" };
  }
  try {
    return await CaduxNotifications.registerFcmToken();
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "fcm-registration-failed",
    };
  }
}

export async function getCachedAndroidFcmToken(): Promise<string | null> {
  if (!isAndroidNative() || typeof CaduxNotifications.getCachedFcmToken !== "function") {
    return null;
  }
  try {
    const result = await CaduxNotifications.getCachedFcmToken();
    const token = result?.token?.trim() ?? "";
    return token || null;
  } catch {
    return null;
  }
}

export async function openAndroidNotificationSettings(): Promise<void> {
  if (!isAndroidNative() || typeof CaduxNotifications.openNotificationSettings !== "function") return;
  await CaduxNotifications.openNotificationSettings().catch(() => undefined);
}

export async function addAndroidFcmTokenListener(
  listener: (payload: { token: string; previousToken?: string }) => void,
): Promise<PluginListenerHandle | null> {
  if (!isAndroidNative() || typeof CaduxNotifications.addListener !== "function") return null;
  try {
    return await CaduxNotifications.addListener("fcmTokenRefreshed", listener);
  } catch {
    return null;
  }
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

export async function setAndroidCallAudioRoute(
  options: boolean | { speaker?: boolean; route?: AndroidAudioRouteKind | "auto"; callType?: "audio" | "video"; active: boolean },
  activeLegacy = true,
): Promise<AndroidAudioRouteState | null> {
  if (!isAndroidNative()) return null;
  const payload = typeof options === "boolean"
    ? { speaker: options, active: activeLegacy }
    : options;
  try {
    const result = await CaduxCalls.setAudioRoute(payload);
    return result && typeof result === "object" ? result : null;
  } catch {
    return null;
  }
}

export async function getAndroidCallAudioRouteState(): Promise<AndroidAudioRouteState | null> {
  if (!isAndroidNative() || typeof CaduxCalls.getAudioRouteState !== "function") return null;
  try {
    return await CaduxCalls.getAudioRouteState();
  } catch {
    return null;
  }
}

export async function requestAndroidCallBluetoothPermission(): Promise<boolean> {
  if (!isAndroidNative() || typeof CaduxCalls.requestBluetoothPermission !== "function") return true;
  try {
    const result = await CaduxCalls.requestBluetoothPermission();
    return Boolean(result?.granted);
  } catch {
    return false;
  }
}

export async function addAndroidAudioRouteListener(
  listener: (state: AndroidAudioRouteState) => void,
): Promise<PluginListenerHandle | null> {
  if (!isAndroidNative() || typeof CaduxCalls.addListener !== "function") return null;
  try {
    return await CaduxCalls.addListener("audioRouteChanged", listener);
  } catch {
    return null;
  }
}

export async function showAndroidIncomingCallNotification(options: {
  callId: string;
  conversationId: string;
  callerName: string;
  callerAvatarEmoji?: string;
  callerAvatarUrl?: string;
  callType: "audio" | "video";
  expiresAtMs?: number;
}): Promise<void> {
  if (!isAndroidNative()) return;
  await CaduxCalls.showIncomingCallNotification(options).catch(() => undefined);
}

export async function clearAndroidIncomingCallNotification(callId: string): Promise<void> {
  if (!isAndroidNative() || !callId) return;
  await CaduxCalls.clearCallNotification({ callId }).catch(() => undefined);
}

export async function getAndroidIncomingCallPermissionStatus(): Promise<AndroidIncomingCallPermissionStatus | null> {
  if (!isAndroidNative() || typeof CaduxCalls.getIncomingCallPermissionStatus !== "function") return null;
  try {
    return await CaduxCalls.getIncomingCallPermissionStatus();
  } catch {
    return null;
  }
}

export async function openAndroidFullScreenIntentSettings(): Promise<void> {
  if (!isAndroidNative() || typeof CaduxCalls.openFullScreenIntentSettings !== "function") return;
  await CaduxCalls.openFullScreenIntentSettings().catch(() => undefined);
}

export async function getAndroidBackgroundOperationStatus(): Promise<{ supported: boolean; unrestricted: boolean } | null> {
  if (!isAndroidNative() || typeof CaduxCalls.getBackgroundOperationStatus !== "function") return null;
  try { return await CaduxCalls.getBackgroundOperationStatus(); } catch { return null; }
}

export async function openAndroidBackgroundOperationSettings(): Promise<void> {
  if (!isAndroidNative() || typeof CaduxCalls.openBackgroundOperationSettings !== "function") return;
  await CaduxCalls.openBackgroundOperationSettings().catch(() => undefined);
}

export async function consumePendingAndroidCallAction(): Promise<AndroidCallIntentPayload | null> {
  if (!isAndroidNative() || typeof CaduxCalls.consumePendingCallAction !== "function") return null;
  try {
    const result = await CaduxCalls.consumePendingCallAction();
    return result?.pending ?? null;
  } catch {
    return null;
  }
}

export async function finishAndroidCallOnlyScreen(): Promise<void> {
  if (!isAndroidNative() || typeof CaduxCalls.finishCallOnlyScreen !== "function") return;
  await CaduxCalls.finishCallOnlyScreen().catch(() => undefined);
}

export async function addAndroidCallActionListener(
  listener: (payload: AndroidCallIntentPayload) => void,
): Promise<PluginListenerHandle | null> {
  if (!isAndroidNative() || typeof CaduxCalls.addListener !== "function") return null;
  try {
    return await CaduxCalls.addListener("callAction", listener);
  } catch {
    return null;
  }
}

export async function startOrUpdateAndroidCallService(options: {
  callId: string;
  conversationId?: string;
  peerName: string;
  callType: "audio" | "video";
  connected: boolean;
  connectedAtMs?: number;
  micMuted: boolean;
  cameraEnabled: boolean;
  statusLabel?: string;
}): Promise<AndroidCallServiceOutcome | null> {
  if (!isAndroidNative() || typeof CaduxCalls.startOrUpdateActiveCallService !== "function") return null;
  try {
    return await CaduxCalls.startOrUpdateActiveCallService(options);
  } catch {
    return { running: false, detail: "plugin-error" };
  }
}

export async function stopAndroidCallService(callId?: string): Promise<void> {
  if (!isAndroidNative() || typeof CaduxCalls.stopActiveCallService !== "function") return;
  await CaduxCalls.stopActiveCallService({ callId: callId ?? "" }).catch(() => undefined);
}

export async function setAndroidVideoPipEligible(eligible: boolean): Promise<{ supported: boolean; eligible: boolean } | null> {
  if (!isAndroidNative() || typeof CaduxCalls.setVideoPipEligible !== "function") return null;
  try {
    return await CaduxCalls.setVideoPipEligible({ eligible });
  } catch {
    return { supported: false, eligible: false };
  }
}

export async function enterAndroidCallPictureInPicture(): Promise<{ supported: boolean; entered: boolean } | null> {
  if (!isAndroidNative() || typeof CaduxCalls.enterPictureInPicture !== "function") return null;
  try {
    return await CaduxCalls.enterPictureInPicture();
  } catch {
    return { supported: false, entered: false };
  }
}

export async function addAndroidActiveCallActionListener(
  listener: (payload: AndroidActiveCallActionPayload) => void,
): Promise<PluginListenerHandle | null> {
  if (!isAndroidNative() || typeof CaduxCalls.addListener !== "function") return null;
  try {
    return await CaduxCalls.addListener("activeCallAction", listener);
  } catch {
    return null;
  }
}

export async function addAndroidPipModeListener(
  listener: (payload: { inPip: boolean }) => void,
): Promise<PluginListenerHandle | null> {
  if (!isAndroidNative() || typeof CaduxCalls.addListener !== "function") return null;
  try {
    return await CaduxCalls.addListener("pipModeChanged", listener);
  } catch {
    return null;
  }
}

export async function addAndroidBackgroundCallLifecycleListener(
  listener: (payload: AndroidBackgroundCallLifecyclePayload) => void,
): Promise<PluginListenerHandle | null> {
  if (!isAndroidNative() || typeof CaduxCalls.addListener !== "function") return null;
  try {
    return await CaduxCalls.addListener("backgroundLifecycle", listener);
  } catch {
    return null;
  }
}

export async function connectAndroidGoogleDrive(options: {
  clientId: string;
  scope: string;
  theme: ThemeName;
  caduxUid: string;
}): Promise<AndroidDriveStatusResult | null> {
  if (!isAndroidNative() || typeof CaduxDrive.connectGoogleDrive !== "function") return null;
  return CaduxDrive.connectGoogleDrive(options);
}

export async function getAndroidGoogleDriveStatus(options: {
  clientId?: string;
  caduxUid: string;
}): Promise<AndroidDriveStatusResult | null> {
  if (!isAndroidNative() || typeof CaduxDrive.getGoogleDriveStatus !== "function") return null;
  try {
    return await CaduxDrive.getGoogleDriveStatus(options);
  } catch {
    return null;
  }
}

export async function disconnectAndroidGoogleDrive(options: { caduxUid: string }): Promise<void> {
  if (!isAndroidNative() || typeof CaduxDrive.disconnectGoogleDrive !== "function") return;
  await CaduxDrive.disconnectGoogleDrive(options).catch(() => undefined);
}

export async function syncAndroidBackupSchedule(options: {
  enabled: boolean;
  nextRunAtMs: number | null;
  frequency: string;
  hour: number;
  minute: number;
  weekday: number;
  dayOfMonth: number;
  month: number;
  timezone: string;
  autoArchiveEnabled: boolean;
  caduxUid: string;
}): Promise<void> {
  if (!isAndroidNative() || typeof CaduxDrive.syncBackupSchedule !== "function") return;
  await CaduxDrive.syncBackupSchedule(options).catch(() => undefined);
}

export function convertAndroidFileSrc(filePath: string): string {
  try {
    return Capacitor.convertFileSrc(filePath);
  } catch {
    return filePath;
  }
}

export async function pickAndroidMedia(
  category: "all" | "image" | "video" | "audio" | "document",
): Promise<AndroidPickedMediaFile | null> {
  if (!isAndroidNative() || typeof CaduxMedia.pickMedia !== "function") return null;
  return CaduxMedia.pickMedia({ category });
}

export async function saveAndroidUploadedTempToLocalStore(options: {
  uid: string;
  conversationId: string;
  mediaId: string;
  tempKey: string;
  fileName: string;
  mimeType: string;
  mediaCategory: string;
  sha256: string;
}): Promise<{ filePath: string; sizeBytes: number } | null> {
  if (!isAndroidNative() || typeof CaduxMedia.saveUploadedTempToLocalStore !== "function") return null;
  return CaduxMedia.saveUploadedTempToLocalStore(options);
}

export async function saveAndroidBase64ToLocalStore(options: {
  uid: string;
  conversationId: string;
  mediaId: string;
  base64Data: string;
  fileName: string;
  mimeType: string;
  mediaCategory: string;
  sha256: string;
}): Promise<{ filePath: string; sizeBytes: number } | null> {
  if (!isAndroidNative() || typeof CaduxMedia.saveBase64ToLocalStore !== "function") return null;
  return CaduxMedia.saveBase64ToLocalStore(options);
}

export async function getAndroidLocalMediaInfo(options: {
  uid: string;
  conversationId: string;
  mediaId: string;
}): Promise<AndroidLocalMediaInfo | null> {
  if (!isAndroidNative() || typeof CaduxMedia.getLocalMediaInfo !== "function") return null;
  try {
    return await CaduxMedia.getLocalMediaInfo(options);
  } catch {
    return { exists: false };
  }
}

export async function listAndroidLocalMedia(uid: string) {
  if (!isAndroidNative() || typeof CaduxMedia.listLocalMedia !== "function") return [];
  try {
    const res = await CaduxMedia.listLocalMedia({ uid });
    return Array.isArray(res?.entries) ? res.entries : [];
  } catch {
    return [];
  }
}

export async function uploadAndroidPresignedPart(options: {
  transferId: string;
  tempKey: string;
  url: string;
  offset: number;
  length: number;
  headers?: Record<string, string>;
}): Promise<{ eTag: string; status: number }> {
  return CaduxMedia.uploadPresignedPart(options);
}

export async function downloadAndroidPresignedToLocal(options: {
  transferId: string;
  uid: string;
  conversationId: string;
  mediaId: string;
  url: string;
  expectedSha256: string;
  expectedSizeBytes: number;
  fileName: string;
  mimeType: string;
  mediaCategory: string;
}): Promise<{ filePath: string; sizeBytes: number }> {
  return CaduxMedia.downloadPresignedToLocal(options);
}

export async function cancelAndroidMediaTransfer(transferId: string): Promise<void> {
  if (!isAndroidNative() || typeof CaduxMedia.cancelTransfer !== "function") return;
  await CaduxMedia.cancelTransfer({ transferId }).catch(() => undefined);
}

export async function openAndroidMediaExternally(options: {
  uid: string;
  conversationId: string;
  mediaId: string;
  fileName: string;
  mimeType: string;
}): Promise<void> {
  if (!isAndroidNative() || typeof CaduxMedia.openMediaExternally !== "function") return;
  await CaduxMedia.openMediaExternally(options);
}

export async function saveAndroidMediaToDownloads(options: {
  uid: string;
  conversationId: string;
  mediaId: string;
  fileName: string;
  mimeType: string;
}): Promise<boolean> {
  if (!isAndroidNative() || typeof CaduxMedia.saveMediaToDownloads !== "function") return false;
  const res = await CaduxMedia.saveMediaToDownloads(options);
  return Boolean(res?.saved);
}

export async function deleteAndroidLocalMedia(options: {
  uid: string;
  conversationId: string;
  mediaId: string;
}): Promise<void> {
  if (!isAndroidNative() || typeof CaduxMedia.deleteLocalMedia !== "function") return;
  await CaduxMedia.deleteLocalMedia(options).catch(() => undefined);
}

export async function syncAndroidMediaWorkerConfig(options: {
  mediaWorkerUrl: string;
  firebaseProjectId: string;
  uid: string;
  deviceId: string;
}): Promise<void> {
  if (!isAndroidNative() || typeof CaduxMedia.syncMediaWorkerConfig !== "function") return;
  await CaduxMedia.syncMediaWorkerConfig(options).catch(() => undefined);
}

export async function enqueueAndroidBackgroundMediaSync(options?: {
  conversationId?: string;
  mediaId?: string;
}): Promise<void> {
  if (!isAndroidNative() || typeof CaduxMedia.enqueueBackgroundMediaSync !== "function") return;
  await CaduxMedia.enqueueBackgroundMediaSync(options ?? {}).catch(() => undefined);
}

export async function addAndroidMediaTransferProgressListener(
  listener: (payload: AndroidMediaTransferProgress) => void,
): Promise<PluginListenerHandle | null> {
  if (!isAndroidNative() || typeof CaduxMedia.addListener !== "function") return null;
  try {
    return await CaduxMedia.addListener("mediaTransferProgress", listener);
  } catch {
    return null;
  }
}
