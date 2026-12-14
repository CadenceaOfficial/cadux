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

const CaduxAuth = registerPlugin<CaduxAuthPlugin>("CaduxAuth");
const CaduxNative = registerPlugin<CaduxNativePlugin>("CaduxNative");
const CaduxUpdater = registerPlugin<CaduxUpdaterPlugin>("CaduxUpdater");

declare global {
  interface Window {
    __caduxHandleBack?: () => boolean;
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
