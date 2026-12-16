import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "firebase/auth";

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => false),
  getPlatform: vi.fn(() => "web"),
  pluginSignIn: vi.fn(async () => ({ idToken: "test-id-token", accessToken: "test-access-token" })),
  pluginSetTheme: vi.fn(async () => undefined),
  pluginGetAppInfo: vi.fn(async () => ({ versionName: "V0.3", versionCode: 3 })),
  pluginCheckForUpdate: vi.fn(async () => ({
    updateAvailable: true,
    currentVersion: "V0.3",
    latestVersion: "V0.4",
    releaseName: "Cadux V0.4",
    notes: "Bug fixes",
    htmlUrl: "https://github.com/CadenceaOfficial/cadux/releases/tag/V0.4",
    downloadUrl: "https://github.com/CadenceaOfficial/cadux/releases/download/V0.4/Cadux-V0.4.apk",
    assetName: "Cadux-V0.4.apk",
    assetSize: 4500000,
  })),
  pluginDownloadAndInstall: vi.fn(async () => ({ status: "installer_opened" as const })),
  pluginAddListener: vi.fn(async (_event: string, cb: (data: { progress: number; bytesDownloaded: number; totalBytes: number }) => void) => {
    cb({ progress: 50, bytesDownloaded: 2250000, totalBytes: 4500000 });
    return { remove: vi.fn(async () => undefined) };
  }),
  pluginRequestNotificationPermission: vi.fn(async () => ({ granted: true })),
  pluginShowMessageNotification: vi.fn(async () => undefined),
  pluginMarkLastNotifiedMessage: vi.fn(async () => undefined),
  pluginClearConversationNotification: vi.fn(async () => undefined),
  pluginSyncBackgroundCredentials: vi.fn(async () => undefined),
  pluginRegisterFcmToken: vi.fn(async () => ({ available: false, reason: "google-services-missing" as string | undefined, token: undefined as string | undefined, previousToken: undefined as string | undefined })),
  pluginGetCachedFcmToken: vi.fn(async () => ({ token: "" })),
  pluginOpenNotificationSettings: vi.fn(async () => undefined),
  pluginNotifAddListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  pluginClearBackgroundCredentials: vi.fn(async () => undefined),
  pluginEnsureMediaPermissions: vi.fn(async () => ({ audioGranted: true, videoGranted: true, granted: true })),
  pluginRequestBluetoothPermission: vi.fn(async () => ({ granted: true })),
  pluginGetAudioRouteState: vi.fn(async () => ({
    active: true,
    selectedRoute: "speaker" as const,
    speaker: true,
    availableRoutes: [
      { id: "bluetooth", kind: "bluetooth" as const, label: "Pixel Buds" },
      { id: "speaker", kind: "speaker" as const, label: "Speaker" },
      { id: "earpiece", kind: "earpiece" as const, label: "Earpiece" },
    ],
    bluetoothPermissionGranted: true,
  })),
  pluginSetAudioRoute: vi.fn(async (opts: { route?: string; speaker?: boolean }) => ({
    active: true,
    selectedRoute: opts.route === "bluetooth" ? ("bluetooth" as const) : opts.speaker ? ("speaker" as const) : ("earpiece" as const),
    speaker: opts.route === "speaker" || Boolean(opts.speaker),
    availableRoutes: [
      { id: "bluetooth", kind: "bluetooth" as const, label: "Pixel Buds" },
      { id: "speaker", kind: "speaker" as const, label: "Speaker" },
      { id: "earpiece", kind: "earpiece" as const, label: "Earpiece" },
    ],
    bluetoothPermissionGranted: true,
  })),
  pluginShowIncomingCallNotification: vi.fn(async () => undefined),
  pluginClearCallNotification: vi.fn(async () => undefined),
  pluginConsumePendingCallAction: vi.fn(async () => ({ pending: null as { callId: string; conversationId?: string; action?: string } | null })),
  pluginGetIncomingCallPermissionStatus: vi.fn(async (): Promise<{
    notificationsGranted: boolean;
    canUseFullScreenIntent: boolean;
    needsFullScreenPermission: boolean;
    callChannelAlertable?: boolean;
    ringerMode?: "normal" | "vibrate" | "silent";
    ringVolumeZero?: boolean;
  }> => ({
    notificationsGranted: true,
    canUseFullScreenIntent: false,
    needsFullScreenPermission: true,
  })),
  pluginOpenFullScreenIntentSettings: vi.fn(async () => undefined),
  pluginStartOrUpdateActiveCallService: vi.fn(async () => ({ running: true, detail: "microphone" })),
  pluginStopActiveCallService: vi.fn(async () => ({ stopped: true })),
  pluginSetVideoPipEligible: vi.fn(async ({ eligible }: { eligible: boolean }) => ({ supported: true, eligible })),
  pluginEnterPictureInPicture: vi.fn(async () => ({ supported: true, entered: true })),
  pluginCallAddListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  signInWithPopup: vi.fn(async () => ({ user: { uid: "web-uid" } as User })),
  signInWithCredential: vi.fn(async () => ({ user: { uid: "android-uid" } as User })),
  reauthenticateWithPopup: vi.fn(async () => ({ user: { uid: "web-uid" } as User })),
  reauthenticateWithCredential: vi.fn(async () => ({ user: { uid: "android-uid" } as User })),
  credentialFromParts: vi.fn((idToken?: string | null, accessToken?: string | null) => ({ idToken, accessToken })),
  emulatorRequested: false,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: mocks.isNativePlatform,
    getPlatform: mocks.getPlatform,
  },
  registerPlugin: (name: string) => {
    if (name === "CaduxAuth") return { signInWithGoogle: mocks.pluginSignIn };
    if (name === "CaduxNative") return { setSystemTheme: mocks.pluginSetTheme };
    if (name === "CaduxUpdater") {
      return {
        getAppInfo: mocks.pluginGetAppInfo,
        checkForUpdate: mocks.pluginCheckForUpdate,
        downloadAndInstall: mocks.pluginDownloadAndInstall,
        addListener: mocks.pluginAddListener,
      };
    }
    if (name === "CaduxNotifications") {
      return {
        requestPermission: mocks.pluginRequestNotificationPermission,
        showMessageNotification: mocks.pluginShowMessageNotification,
        markLastNotifiedMessage: mocks.pluginMarkLastNotifiedMessage,
        clearConversationNotification: mocks.pluginClearConversationNotification,
        syncBackgroundCredentials: mocks.pluginSyncBackgroundCredentials,
        registerFcmToken: mocks.pluginRegisterFcmToken,
        getCachedFcmToken: mocks.pluginGetCachedFcmToken,
        openNotificationSettings: mocks.pluginOpenNotificationSettings,
        clearBackgroundCredentials: mocks.pluginClearBackgroundCredentials,
        addListener: mocks.pluginNotifAddListener,
      };
    }
    if (name === "CaduxCalls") {
      return {
        ensureMediaPermissions: mocks.pluginEnsureMediaPermissions,
        requestBluetoothPermission: mocks.pluginRequestBluetoothPermission,
        getAudioRouteState: mocks.pluginGetAudioRouteState,
        setAudioRoute: mocks.pluginSetAudioRoute,
        showIncomingCallNotification: mocks.pluginShowIncomingCallNotification,
        clearCallNotification: mocks.pluginClearCallNotification,
        consumePendingCallAction: mocks.pluginConsumePendingCallAction,
        getIncomingCallPermissionStatus: mocks.pluginGetIncomingCallPermissionStatus,
        openFullScreenIntentSettings: mocks.pluginOpenFullScreenIntentSettings,
        startOrUpdateActiveCallService: mocks.pluginStartOrUpdateActiveCallService,
        stopActiveCallService: mocks.pluginStopActiveCallService,
        setVideoPipEligible: mocks.pluginSetVideoPipEligible,
        enterPictureInPicture: mocks.pluginEnterPictureInPicture,
        addListener: mocks.pluginCallAddListener,
      };
    }
    return {};
  },
}));

vi.mock("../../src/firebase/client", () => ({
  auth: {},
  get emulatorRequested() {
    return mocks.emulatorRequested;
  },
  firebaseWebConfig: {
    apiKey: "test-api-key",
    authDomain: "cadux-22a5d.firebaseapp.com",
    projectId: "cadux-22a5d",
    appId: "1:545375535136:web:test",
    messagingSenderId: "545375535136",
  },
  requireAuth: () => ({}),
}));

vi.mock("firebase/auth", () => {
  class MockGoogleAuthProvider {
    setCustomParameters = vi.fn();
    static credential = mocks.credentialFromParts;
  }
  return {
    GoogleAuthProvider: MockGoogleAuthProvider,
    onAuthStateChanged: vi.fn(() => () => undefined),
    signInWithPopup: mocks.signInWithPopup,
    signInWithCredential: mocks.signInWithCredential,
    reauthenticateWithPopup: mocks.reauthenticateWithPopup,
    reauthenticateWithCredential: mocks.reauthenticateWithCredential,
    signOut: vi.fn(async () => undefined),
  };
});

import { reauthenticateWithGoogle, signInWithGoogle } from "../../src/firebase/auth";
import {
  addAndroidActiveCallActionListener,
  addAndroidAudioRouteListener,
  addAndroidBackgroundCallLifecycleListener,
  addAndroidCallActionListener,
  addAndroidFcmTokenListener,
  addAndroidPipModeListener,
  checkAndroidUpdate,
  clearAndroidBackgroundCredentials,
  clearAndroidConversationNotification,
  consumePendingAndroidCallAction,
  downloadAndInstallAndroidUpdate,
  ensureAndroidCallMediaPermissions,
  enterAndroidCallPictureInPicture,
  getAndroidAppInfo,
  getAndroidCallAudioRouteState,
  getAndroidIncomingCallPermissionStatus,
  getCachedAndroidFcmToken,
  isAndroidNative,
  markAndroidLastNotifiedMessage,
  openAndroidFullScreenIntentSettings,
  openAndroidNotificationSettings,
  registerAndroidBackHandler,
  registerAndroidFcmToken,
  requestAndroidCallBluetoothPermission,
  requestAndroidNotificationPermission,
  setAndroidCallAudioRoute,
  setAndroidVideoPipEligible,
  showAndroidIncomingCallNotification,
  showAndroidMessageNotification,
  startOrUpdateAndroidCallService,
  stopAndroidCallService,
  syncAndroidBackgroundCredentials,
} from "../../src/native/android";

describe("Android native bridge", () => {
  beforeEach(() => {
    mocks.isNativePlatform.mockReturnValue(false);
    mocks.getPlatform.mockReturnValue("web");
    mocks.emulatorRequested = false;
    mocks.signInWithPopup.mockClear();
    mocks.signInWithCredential.mockClear();
    mocks.pluginSignIn.mockClear();
    mocks.pluginRequestBluetoothPermission.mockClear();
    mocks.pluginGetAudioRouteState.mockClear();
    mocks.pluginSetAudioRoute.mockClear();
    mocks.pluginCallAddListener.mockClear();
    document.body.innerHTML = "";
    delete window.__caduxHandleBack;
  });

  afterEach(() => {
    document.body.innerHTML = "";
    delete window.__caduxHandleBack;
  });

  it("uses popup sign-in on web and native credential bridge on Android", async () => {
    expect(isAndroidNative()).toBe(false);
    const webUser = await signInWithGoogle();
    expect(webUser.uid).toBe("web-uid");
    expect(mocks.signInWithPopup).toHaveBeenCalledTimes(1);

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");
    expect(isAndroidNative()).toBe(true);

    const androidUser = await signInWithGoogle();
    expect(androidUser.uid).toBe("android-uid");
    expect(mocks.pluginSignIn).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "cadux-22a5d",
      theme: "dark",
    }));
    expect(mocks.credentialFromParts).toHaveBeenCalledWith("test-id-token", "test-access-token");
    expect(mocks.signInWithCredential).toHaveBeenCalledTimes(1);
  });

  it("reauthenticates via Android bridge and rejects mismatched accounts", async () => {
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");

    await reauthenticateWithGoogle({ uid: "android-uid" } as User);
    expect(mocks.reauthenticateWithCredential).toHaveBeenCalledTimes(1);

    await expect(reauthenticateWithGoogle({ uid: "other-uid" } as User)).rejects.toThrow(
      "Reauthentication must use the Google account currently signed in to Cadux.",
    );
  });

  it("maps native cancellation errors to auth/popup-closed-by-user", async () => {
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");
    mocks.pluginSignIn.mockRejectedValueOnce(Object.assign(new Error("cancelled"), { code: "auth/popup-closed-by-user" }));

    await expect(signInWithGoogle()).rejects.toMatchObject({ code: "auth/popup-closed-by-user" });
  });

  it("handles Android back button overlays and returns false when at root", () => {
    registerAndroidBackHandler();
    expect(window.__caduxHandleBack).toBeTypeOf("function");

    const closeBtn = document.createElement("button");
    closeBtn.className = "details-close";
    const clicked = vi.fn();
    closeBtn.addEventListener("click", clicked);
    const overlay = document.createElement("div");
    overlay.className = "details-overlay";
    overlay.appendChild(closeBtn);
    document.body.appendChild(overlay);

    expect(window.__caduxHandleBack?.()).toBe(true);
    expect(clicked).toHaveBeenCalledTimes(1);

    document.body.innerHTML = "";
    window.history.replaceState({}, "", "/");
    expect(window.__caduxHandleBack?.()).toBe(false);
  });

  it("checks and installs Android app updates only on native Android", async () => {
    expect(await getAndroidAppInfo()).toBeNull();
    expect(await checkAndroidUpdate()).toBeNull();

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");

    expect(await getAndroidAppInfo()).toEqual({ versionName: "V0.3", versionCode: 3 });
    const update = await checkAndroidUpdate();
    expect(update?.updateAvailable).toBe(true);
    expect(update?.latestVersion).toBe("V0.4");

    const progressEvents: number[] = [];
    const status = await downloadAndInstallAndroidUpdate(update!.downloadUrl, (p) => progressEvents.push(p.progress));
    expect(status).toBe("installer_opened");
    expect(progressEvents).toEqual([50]);
  });

  it("gates Android message notification helpers on native platform and forwards payloads", async () => {
    expect(await requestAndroidNotificationPermission()).toBe(false);
    await showAndroidMessageNotification({
      conversationId: "conv-1",
      senderName: "Alex",
      conversationTitle: "Alex",
      messageText: "Hello there",
      messageId: "msg-1",
    });
    expect(mocks.pluginShowMessageNotification).not.toHaveBeenCalled();

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");

    expect(await requestAndroidNotificationPermission()).toBe(true);
    await showAndroidMessageNotification({
      conversationId: "conv-1",
      senderName: "Alex",
      conversationTitle: "Alex",
      messageText: "Hello there",
      messageId: "msg-1",
      isGroup: false,
    });
    expect(mocks.pluginShowMessageNotification).toHaveBeenCalledWith({
      conversationId: "conv-1",
      senderName: "Alex",
      conversationTitle: "Alex",
      messageText: "Hello there",
      messageId: "msg-1",
      isGroup: false,
    });

    await markAndroidLastNotifiedMessage("conv-1", "msg-2");
    expect(mocks.pluginMarkLastNotifiedMessage).toHaveBeenCalledWith({ conversationId: "conv-1", messageId: "msg-2" });

    await clearAndroidConversationNotification("conv-1");
    expect(mocks.pluginClearConversationNotification).toHaveBeenCalledWith({ conversationId: "conv-1" });

    await syncAndroidBackgroundCredentials({
      apiKey: "key-1",
      projectId: "proj-1",
      uid: "user-1",
      refreshToken: "refresh-1",
    });
    expect(mocks.pluginSyncBackgroundCredentials).toHaveBeenCalledWith({
      apiKey: "key-1",
      projectId: "proj-1",
      uid: "user-1",
      refreshToken: "refresh-1",
    });

    await clearAndroidBackgroundCredentials();
    expect(mocks.pluginClearBackgroundCredentials).toHaveBeenCalledTimes(1);
  });

  it("grants web media fallback on non-Android and delegates Android call permissions to CaduxCalls", async () => {
    mocks.isNativePlatform.mockReturnValue(false);
    expect(await ensureAndroidCallMediaPermissions(true)).toEqual({
      audioGranted: true,
      videoGranted: true,
      granted: true,
    });
    expect(mocks.pluginEnsureMediaPermissions).not.toHaveBeenCalled();

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");
    mocks.pluginEnsureMediaPermissions.mockResolvedValueOnce({
      audioGranted: true,
      videoGranted: true,
      granted: true,
    });
    await expect(ensureAndroidCallMediaPermissions(true)).resolves.toEqual({
      audioGranted: true,
      videoGranted: true,
      granted: true,
    });
    expect(mocks.pluginEnsureMediaPermissions).toHaveBeenCalledWith({ video: true });
  });

  it("uses popup emulator sign-in on Android when Firebase Emulators are enabled", async () => {
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");
    mocks.emulatorRequested = true;

    const emulatorUser = await signInWithGoogle();
    expect(emulatorUser.uid).toBe("web-uid");
    expect(mocks.signInWithPopup).toHaveBeenCalledTimes(1);
    expect(mocks.pluginSignIn).not.toHaveBeenCalled();
  });

  it("bridges Android full-screen call notifications, permissions settings, action listeners, and safe FCM token check", async () => {
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");

    expect(await registerAndroidFcmToken()).toEqual({
      available: false,
      reason: "google-services-missing",
    });

    await showAndroidIncomingCallNotification({
      callId: "call-fs-1",
      conversationId: "conv-fs-1",
      callerName: "@alice",
      callerAvatarEmoji: "🦊",
      callerAvatarUrl: "https://lh3.googleusercontent.com/a/test",
      callType: "video",
      expiresAtMs: 999999999,
    });
    expect(mocks.pluginShowIncomingCallNotification).toHaveBeenCalledWith(expect.objectContaining({
      callId: "call-fs-1",
      callerAvatarEmoji: "🦊",
      callType: "video",
    }));

    expect(await getAndroidIncomingCallPermissionStatus()).toEqual({
      notificationsGranted: true,
      canUseFullScreenIntent: false,
      needsFullScreenPermission: true,
    });

    mocks.pluginGetIncomingCallPermissionStatus.mockResolvedValueOnce({
      notificationsGranted: true,
      canUseFullScreenIntent: true,
      needsFullScreenPermission: false,
      callChannelAlertable: false,
      ringerMode: "vibrate",
      ringVolumeZero: false,
    });
    expect(await getAndroidIncomingCallPermissionStatus()).toEqual({
      notificationsGranted: true,
      canUseFullScreenIntent: true,
      needsFullScreenPermission: false,
      callChannelAlertable: false,
      ringerMode: "vibrate",
      ringVolumeZero: false,
    });

    await openAndroidFullScreenIntentSettings();
    expect(mocks.pluginOpenFullScreenIntentSettings).toHaveBeenCalledTimes(1);

    const listener = vi.fn();
    const handle = await addAndroidCallActionListener(listener);
    expect(handle).not.toBeNull();
    expect(mocks.pluginCallAddListener).toHaveBeenCalledWith("callAction", listener);
  });

  it("bridges Android call audio routing, Bluetooth permission, and hotplug listeners with safe web fallbacks", async () => {
    mocks.isNativePlatform.mockReturnValue(false);
    expect(await getAndroidCallAudioRouteState()).toBeNull();
    expect(await setAndroidCallAudioRoute({ route: "bluetooth", callType: "audio", active: true })).toBeNull();
    expect(await requestAndroidCallBluetoothPermission()).toBe(true);
    expect(await addAndroidAudioRouteListener(vi.fn())).toBeNull();

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");

    const state = await getAndroidCallAudioRouteState();
    expect(state?.selectedRoute).toBe("speaker");
    expect(state?.availableRoutes.map((route) => route.kind)).toEqual(["bluetooth", "speaker", "earpiece"]);

    const updated = await setAndroidCallAudioRoute({ route: "bluetooth", callType: "audio", active: true });
    expect(mocks.pluginSetAudioRoute).toHaveBeenCalledWith({ route: "bluetooth", callType: "audio", active: true });
    expect(updated?.selectedRoute).toBe("bluetooth");

    expect(await requestAndroidCallBluetoothPermission()).toBe(true);
    expect(mocks.pluginRequestBluetoothPermission).toHaveBeenCalledTimes(1);

    const routeListener = vi.fn();
    const routeHandle = await addAndroidAudioRouteListener(routeListener);
    expect(routeHandle).not.toBeNull();
    expect(mocks.pluginCallAddListener).toHaveBeenCalledWith("audioRouteChanged", routeListener);
  });

  it("bridges Android foreground active call service, PiP controls, and background lifecycle listeners", async () => {
    mocks.isNativePlatform.mockReturnValue(false);
    expect(await startOrUpdateAndroidCallService({
      callId: "call-fgs-1",
      peerName: "Bob",
      callType: "audio",
      connected: true,
      micMuted: false,
      cameraEnabled: false,
    })).toBeNull();
    expect(await setAndroidVideoPipEligible(true)).toBeNull();
    expect(await enterAndroidCallPictureInPicture()).toBeNull();
    expect(await addAndroidActiveCallActionListener(vi.fn())).toBeNull();
    expect(await addAndroidPipModeListener(vi.fn())).toBeNull();
    expect(await addAndroidBackgroundCallLifecycleListener(vi.fn())).toBeNull();

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");

    const started = await startOrUpdateAndroidCallService({
      callId: "call-fgs-1",
      conversationId: "dm_1",
      peerName: "Bob",
      callType: "video",
      connected: true,
      connectedAtMs: 123456,
      micMuted: true,
      cameraEnabled: true,
      statusLabel: "Connected",
    });
    expect(started).toEqual({ running: true, detail: "microphone" });
    expect(mocks.pluginStartOrUpdateActiveCallService).toHaveBeenCalledWith(expect.objectContaining({
      callId: "call-fgs-1",
      micMuted: true,
      cameraEnabled: true,
    }));

    expect(await setAndroidVideoPipEligible(true)).toEqual({ supported: true, eligible: true });
    expect(await enterAndroidCallPictureInPicture()).toEqual({ supported: true, entered: true });
    await stopAndroidCallService("call-fgs-1");
    expect(mocks.pluginStopActiveCallService).toHaveBeenCalledWith({ callId: "call-fgs-1" });

    const actionFn = vi.fn();
    const pipFn = vi.fn();
    const bgFn = vi.fn();
    await addAndroidActiveCallActionListener(actionFn);
    await addAndroidPipModeListener(pipFn);
    await addAndroidBackgroundCallLifecycleListener(bgFn);
    expect(mocks.pluginCallAddListener).toHaveBeenCalledWith("activeCallAction", actionFn);
    expect(mocks.pluginCallAddListener).toHaveBeenCalledWith("pipModeChanged", pipFn);
    expect(mocks.pluginCallAddListener).toHaveBeenCalledWith("backgroundLifecycle", bgFn);
  });

  it("bridges cached FCM token lookup, refresh listeners, notification settings, and pending cold-start call action", async () => {
    mocks.isNativePlatform.mockReturnValue(false);
    expect(await getCachedAndroidFcmToken()).toBeNull();
    expect(await addAndroidFcmTokenListener(vi.fn())).toBeNull();
    expect(await consumePendingAndroidCallAction()).toBeNull();
    await openAndroidNotificationSettings();
    expect(mocks.pluginOpenNotificationSettings).not.toHaveBeenCalled();

    mocks.isNativePlatform.mockReturnValue(true);
    mocks.getPlatform.mockReturnValue("android");
    mocks.pluginGetCachedFcmToken.mockResolvedValueOnce({ token: "cached-fcm-token-123" });
    mocks.pluginRegisterFcmToken.mockResolvedValueOnce({
      available: true,
      token: "new-fcm-token-456",
      previousToken: "cached-fcm-token-123",
      reason: undefined,
    });
    mocks.pluginConsumePendingCallAction.mockResolvedValueOnce({
      pending: { callId: "call-cold-9", action: "accept", conversationId: "dm-9" },
    });

    expect(await getCachedAndroidFcmToken()).toBe("cached-fcm-token-123");
    expect(await registerAndroidFcmToken()).toEqual({
      available: true,
      token: "new-fcm-token-456",
      previousToken: "cached-fcm-token-123",
      reason: undefined,
    });
    const refreshListener = vi.fn();
    await addAndroidFcmTokenListener(refreshListener);
    expect(mocks.pluginNotifAddListener).toHaveBeenCalledWith("fcmTokenRefreshed", refreshListener);

    await openAndroidNotificationSettings();
    expect(mocks.pluginOpenNotificationSettings).toHaveBeenCalledTimes(1);

    expect(await consumePendingAndroidCallAction()).toEqual({
      callId: "call-cold-9",
      action: "accept",
      conversationId: "dm-9",
    });
  });
});
