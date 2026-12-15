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
  pluginClearBackgroundCredentials: vi.fn(async () => undefined),
  pluginEnsureMediaPermissions: vi.fn(async () => ({ audioGranted: true, videoGranted: true, granted: true })),
  pluginSetAudioRoute: vi.fn(async ({ speaker }: { speaker: boolean }) => ({ speaker })),
  pluginShowIncomingCallNotification: vi.fn(async () => undefined),
  pluginClearCallNotification: vi.fn(async () => undefined),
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
        clearBackgroundCredentials: mocks.pluginClearBackgroundCredentials,
      };
    }
    if (name === "CaduxCalls") {
      return {
        ensureMediaPermissions: mocks.pluginEnsureMediaPermissions,
        setAudioRoute: mocks.pluginSetAudioRoute,
        showIncomingCallNotification: mocks.pluginShowIncomingCallNotification,
        clearCallNotification: mocks.pluginClearCallNotification,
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
  checkAndroidUpdate,
  clearAndroidBackgroundCredentials,
  clearAndroidConversationNotification,
  downloadAndInstallAndroidUpdate,
  ensureAndroidCallMediaPermissions,
  getAndroidAppInfo,
  isAndroidNative,
  markAndroidLastNotifiedMessage,
  registerAndroidBackHandler,
  requestAndroidNotificationPermission,
  showAndroidMessageNotification,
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
});
