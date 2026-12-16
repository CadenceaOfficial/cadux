import { emulatorRequested } from "../firebase/client";
import type { DriveConnectionState, DriveStorageQuota } from "./backupTypes";

export const GOOGLE_DRIVE_BACKUP_SCOPES = [
  "https://www.googleapis.com/auth/drive.file",
  "openid",
  "email",
  "profile",
] as const;

const DRIVE_OAUTH_CHANNEL = "cadux-drive-oauth-v1";
const DRIVE_META_PREFIX = "cadux:drive-meta:v1:";
const DRIVE_TOKEN_SESSION_PREFIX = "cadux:drive-token:v1:";

export interface StoredDriveMeta {
  connected: boolean;
  needsReauth: boolean;
  accountEmail: string | null;
  accountName: string | null;
  mode: "google-oauth" | "emulator-sandbox" | "unconfigured";
  storageQuota: DriveStorageQuota | null;
  lastError: string;
}

interface StoredDriveToken {
  accessToken: string;
  expiresAtMs: number;
  scope: string;
}

const memoryTokens = new Map<string, StoredDriveToken>();

export class DriveAuthExpiredError extends Error {
  constructor(message = "Google Drive authorization expired or was revoked. Reconnect your Google account.") {
    super(message);
    this.name = "DriveAuthExpiredError";
  }
}

export function getWebDriveClientId(): string {
  return import.meta.env.VITE_GOOGLE_DRIVE_CLIENT_ID?.trim() ?? "";
}

export function getAndroidDriveClientId(): string {
  return (
    import.meta.env.VITE_GOOGLE_DRIVE_ANDROID_CLIENT_ID?.trim()
    || import.meta.env.VITE_GOOGLE_DRIVE_CLIENT_ID?.trim()
    || ""
  );
}

export function isDriveEmulatorSandboxMode(): boolean {
  return emulatorRequested && !getWebDriveClientId();
}

export function getInitialDriveConnectionState(uid: string): DriveConnectionState {
  const defaultMode: DriveConnectionState["mode"] = isDriveEmulatorSandboxMode()
    ? "emulator-sandbox"
    : getWebDriveClientId()
      ? "google-oauth"
      : "unconfigured";
  if (!uid) {
    return {
      connected: false,
      needsReauth: false,
      accountEmail: null,
      accountName: null,
      mode: defaultMode,
      storageQuota: null,
      lastError: "",
    };
  }
  const saved = readLocalMeta(uid);
  if (saved) {
    return {
      ...saved,
      mode: saved.mode === "unconfigured" ? defaultMode : saved.mode,
    };
  }
  return {
    connected: false,
    needsReauth: false,
    accountEmail: null,
    accountName: null,
    mode: defaultMode,
    storageQuota: null,
    lastError: "",
  };
}

function readLocalMeta(uid: string): StoredDriveMeta | null {
  if (!uid || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(`${DRIVE_META_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDriveMeta>;
    return {
      connected: parsed.connected === true,
      needsReauth: parsed.needsReauth === true,
      accountEmail: typeof parsed.accountEmail === "string" ? parsed.accountEmail : null,
      accountName: typeof parsed.accountName === "string" ? parsed.accountName : null,
      mode:
        parsed.mode === "google-oauth" || parsed.mode === "emulator-sandbox"
          ? parsed.mode
          : "unconfigured",
      storageQuota: parsed.storageQuota ?? null,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : "",
    };
  } catch {
    return null;
  }
}

function writeLocalMeta(uid: string, meta: StoredDriveMeta | null): void {
  if (!uid || typeof localStorage === "undefined") return;
  try {
    if (!meta) {
      localStorage.removeItem(`${DRIVE_META_PREFIX}${uid}`);
    } else {
      localStorage.setItem(`${DRIVE_META_PREFIX}${uid}`, JSON.stringify(meta));
    }
  } catch {
    // Ignore storage unavailability in restricted browser modes.
  }
}

function writeSessionToken(uid: string, token: StoredDriveToken | null): void {
  if (!uid) return;
  if (!token) {
    memoryTokens.delete(uid);
  } else {
    memoryTokens.set(uid, token);
  }
  if (typeof sessionStorage === "undefined") return;
  try {
    if (!token) {
      sessionStorage.removeItem(`${DRIVE_TOKEN_SESSION_PREFIX}${uid}`);
    } else {
      sessionStorage.setItem(`${DRIVE_TOKEN_SESSION_PREFIX}${uid}`, JSON.stringify(token));
    }
  } catch {
    // Keep in-memory token when sessionStorage is restricted.
  }
}

function readSessionToken(uid: string): StoredDriveToken | null {
  if (!uid) return null;
  const mem = memoryTokens.get(uid);
  if (mem && mem.expiresAtMs > Date.now() + 30_000) {
    return mem;
  }
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(`${DRIVE_TOKEN_SESSION_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDriveToken>;
    if (
      typeof parsed.accessToken === "string"
      && parsed.accessToken.length > 0
      && typeof parsed.expiresAtMs === "number"
      && parsed.expiresAtMs > Date.now() + 30_000
    ) {
      const valid: StoredDriveToken = {
        accessToken: parsed.accessToken,
        expiresAtMs: parsed.expiresAtMs,
        scope: typeof parsed.scope === "string" ? parsed.scope : "",
      };
      memoryTokens.set(uid, valid);
      return valid;
    }
    sessionStorage.removeItem(`${DRIVE_TOKEN_SESSION_PREFIX}${uid}`);
  } catch {
    // Ignore parse errors.
  }
  return null;
}

function createOAuthState(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function buildWebDriveRedirectUri(): string {
  const base = import.meta.env.BASE_URL || "/";
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  return new URL(`${normalizedBase}drive-auth-callback.html`, window.location.origin).toString();
}

async function fetchGoogleAccountIdentity(accessToken: string): Promise<{
  email: string | null;
  name: string | null;
}> {
  const response = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (response.status === 401 || response.status === 403) {
    throw new DriveAuthExpiredError();
  }
  if (!response.ok) {
    return { email: null, name: null };
  }
  const data = (await response.json()) as { email?: string; name?: string };
  return {
    email: typeof data.email === "string" && data.email.trim() ? data.email.trim() : null,
    name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : null,
  };
}

export async function getDriveConnectionState(uid: string): Promise<DriveConnectionState> {
  if (!uid) {
    return {
      connected: false,
      needsReauth: false,
      accountEmail: null,
      accountName: null,
      mode: "unconfigured",
      storageQuota: null,
      lastError: "",
    };
  }

  const { getAndroidGoogleDriveStatus, isAndroidNative } = await import("../native/android");
  if (isAndroidNative() && !isDriveEmulatorSandboxMode()) {
    const clientId = getAndroidDriveClientId();
    const nativeStatus = await getAndroidGoogleDriveStatus({ clientId, caduxUid: uid });
    if (nativeStatus) {
      if (nativeStatus.accessToken && nativeStatus.expiresAtMs) {
        writeSessionToken(uid, {
          accessToken: nativeStatus.accessToken,
          expiresAtMs: nativeStatus.expiresAtMs,
          scope: GOOGLE_DRIVE_BACKUP_SCOPES.join(" "),
        });
      }
      const nextMeta: StoredDriveMeta = {
        connected: nativeStatus.connected,
        needsReauth: Boolean(nativeStatus.needsReauth),
        accountEmail: nativeStatus.accountEmail ?? null,
        accountName: nativeStatus.accountName ?? null,
        mode: clientId || nativeStatus.connected ? "google-oauth" : "unconfigured",
        storageQuota: readLocalMeta(uid)?.storageQuota ?? null,
        lastError: "",
      };
      writeLocalMeta(uid, nextMeta);
      return nextMeta;
    }
  }

  const saved = readLocalMeta(uid);
  if (isDriveEmulatorSandboxMode()) {
    if (saved?.connected && saved.mode === "emulator-sandbox") {
      return saved;
    }
    return {
      connected: false,
      needsReauth: false,
      accountEmail: null,
      accountName: null,
      mode: "emulator-sandbox",
      storageQuota: saved?.storageQuota ?? null,
      lastError: "",
    };
  }

  const webClientId = getWebDriveClientId();
  if (!webClientId && !(saved?.mode === "google-oauth" && saved.connected)) {
    return {
      connected: false,
      needsReauth: false,
      accountEmail: null,
      accountName: null,
      mode: "unconfigured",
      storageQuota: null,
      lastError: "",
    };
  }

  const token = readSessionToken(uid);
  if (saved?.connected) {
    return {
      ...saved,
      needsReauth: saved.needsReauth || !token,
    };
  }

  return {
    connected: false,
    needsReauth: false,
    accountEmail: null,
    accountName: null,
    mode: "google-oauth",
    storageQuota: null,
    lastError: "",
  };
}

export function saveDriveQuotaSnapshot(uid: string, quota: DriveStorageQuota | null, lastError = ""): void {
  if (!uid) return;
  const current = readLocalMeta(uid);
  if (!current) return;
  writeLocalMeta(uid, {
    ...current,
    storageQuota: quota ?? current.storageQuota,
    lastError,
  });
}

export function markDriveConnectionNeedsReauth(uid: string, message: string): DriveConnectionState {
  writeSessionToken(uid, null);
  const current = readLocalMeta(uid);
  const next: StoredDriveMeta = {
    connected: Boolean(current?.connected),
    needsReauth: true,
    accountEmail: current?.accountEmail ?? null,
    accountName: current?.accountName ?? null,
    mode: current?.mode ?? (isDriveEmulatorSandboxMode() ? "emulator-sandbox" : "google-oauth"),
    storageQuota: current?.storageQuota ?? null,
    lastError: message,
  };
  writeLocalMeta(uid, next);
  return next;
}

export async function getValidDriveAccessToken(uid: string): Promise<string | null> {
  if (!uid) return null;
  if (isDriveEmulatorSandboxMode()) {
    const meta = readLocalMeta(uid);
    return meta?.connected && meta.mode === "emulator-sandbox" ? `emulator-drive-token:${uid}` : null;
  }

  const sessionToken = readSessionToken(uid);
  if (sessionToken) return sessionToken.accessToken;

  const { getAndroidGoogleDriveStatus, isAndroidNative } = await import("../native/android");
  if (isAndroidNative()) {
    const nativeStatus = await getAndroidGoogleDriveStatus({
      clientId: getAndroidDriveClientId(),
      caduxUid: uid,
    });
    if (nativeStatus?.connected && nativeStatus.accessToken && nativeStatus.expiresAtMs) {
      writeSessionToken(uid, {
        accessToken: nativeStatus.accessToken,
        expiresAtMs: nativeStatus.expiresAtMs,
        scope: GOOGLE_DRIVE_BACKUP_SCOPES.join(" "),
      });
      return nativeStatus.accessToken;
    }
  }
  return null;
}

export async function connectGoogleDriveAccount(
  uid: string,
  options?: { emailHint?: string | null; theme?: "light" | "dark" },
): Promise<DriveConnectionState> {
  if (!uid) {
    throw new Error("Sign in to Cadux before connecting Google Drive backups.");
  }

  if (isDriveEmulatorSandboxMode()) {
    const email = options?.emailHint?.trim() || `${uid.slice(0, 10)}@drive-emulator.local`;
    const meta: StoredDriveMeta = {
      connected: true,
      needsReauth: false,
      accountEmail: email,
      accountName: "Emulator Drive Sandbox",
      mode: "emulator-sandbox",
      storageQuota: {
        limitBytes: 15 * 1024 * 1024 * 1024,
        usageBytes: 0,
        usageInDriveBytes: 0,
      },
      lastError: "",
    };
    writeLocalMeta(uid, meta);
    writeSessionToken(uid, {
      accessToken: `emulator-drive-token:${uid}`,
      expiresAtMs: Date.now() + 86_400_000,
      scope: GOOGLE_DRIVE_BACKUP_SCOPES.join(" "),
    });
    return meta;
  }

  const { connectAndroidGoogleDrive, isAndroidNative } = await import("../native/android");
  if (isAndroidNative()) {
    const androidClientId = getAndroidDriveClientId();
    if (!androidClientId) {
      throw new Error(
        "Google Drive OAuth is not configured for this APK yet. Set VITE_GOOGLE_DRIVE_ANDROID_CLIENT_ID with a public Google OAuth Client ID.",
      );
    }
    const nativeRes = await connectAndroidGoogleDrive({
      clientId: androidClientId,
      scope: GOOGLE_DRIVE_BACKUP_SCOPES.join(" "),
      theme: options?.theme ?? "dark",
      caduxUid: uid,
    });
    if (!nativeRes?.connected || !nativeRes.accessToken) {
      throw new Error("Google Drive authorization was cancelled or did not return an access token.");
    }
    writeSessionToken(uid, {
      accessToken: nativeRes.accessToken,
      expiresAtMs: nativeRes.expiresAtMs ?? Date.now() + 3500_000,
      scope: GOOGLE_DRIVE_BACKUP_SCOPES.join(" "),
    });
    const identity = nativeRes.accountEmail
      ? { email: nativeRes.accountEmail, name: nativeRes.accountName ?? null }
      : await fetchGoogleAccountIdentity(nativeRes.accessToken);
    const meta: StoredDriveMeta = {
      connected: true,
      needsReauth: false,
      accountEmail: identity.email,
      accountName: identity.name,
      mode: "google-oauth",
      storageQuota: null,
      lastError: "",
    };
    writeLocalMeta(uid, meta);
    return meta;
  }

  const clientId = getWebDriveClientId();
  if (!clientId) {
    throw new Error(
      "Google Drive OAuth is not configured for this web build yet. Add a public VITE_GOOGLE_DRIVE_CLIENT_ID with authorized redirect URI matching /drive-auth-callback.html.",
    );
  }

  const state = createOAuthState();
  const redirectUri = buildWebDriveRedirectUri();
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "token");
  authUrl.searchParams.set("scope", GOOGLE_DRIVE_BACKUP_SCOPES.join(" "));
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("prompt", "consent select_account");
  authUrl.searchParams.set("include_granted_scopes", "false");

  const tokenResult = await new Promise<{ accessToken: string; expiresIn: number; scope: string }>((resolve, reject) => {
    const popup = window.open(authUrl.toString(), "cadux-google-drive-oauth", "width=500,height=640,popup=yes");
    if (!popup) {
      reject(new Error("Popup blocked by the browser. Allow popups for Cadux to connect Google Drive."));
      return;
    }

    let settled = false;
    let channel: BroadcastChannel | null = null;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      window.clearInterval(closedWatch);
      window.clearTimeout(timeoutId);
      channel?.close();
    };

    const handlePayload = (raw: unknown) => {
      if (settled || !raw || typeof raw !== "object") return;
      const data = raw as {
        type?: unknown;
        state?: unknown;
        accessToken?: unknown;
        expiresIn?: unknown;
        scope?: unknown;
        error?: unknown;
      };
      if (data.type !== "cadux:drive-oauth-result" || data.state !== state) return;
      settled = true;
      cleanup();
      if (typeof data.error === "string" && data.error) {
        reject(new Error(data.error === "access_denied"
          ? "Google Drive permission was denied."
          : `Google Drive authorization failed (${data.error}).`));
        return;
      }
      if (typeof data.accessToken !== "string" || !data.accessToken) {
        reject(new Error("Google Drive did not return an OAuth access token."));
        return;
      }
      const expiresIn = typeof data.expiresIn === "number" && Number.isFinite(data.expiresIn)
        ? Math.max(60, data.expiresIn)
        : 3600;
      resolve({
        accessToken: data.accessToken,
        expiresIn,
        scope: typeof data.scope === "string" ? data.scope : GOOGLE_DRIVE_BACKUP_SCOPES.join(" "),
      });
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      handlePayload(event.data);
    };

    window.addEventListener("message", onMessage);
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(DRIVE_OAUTH_CHANNEL);
      channel.onmessage = (event) => handlePayload(event.data);
    }

    const closedWatch = window.setInterval(() => {
      if (settled) return;
      if (popup.closed) {
        window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error("Google Drive authorization window was closed before finishing."));
        }, 350);
      }
    }, 300);

    const timeoutId = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        popup.close();
      } catch {
        // Ignore popup close error.
      }
      reject(new Error("Google Drive authorization timed out."));
    }, 180_000);
  });

  writeSessionToken(uid, {
    accessToken: tokenResult.accessToken,
    expiresAtMs: Date.now() + tokenResult.expiresIn * 1000,
    scope: tokenResult.scope,
  });

  const identity = await fetchGoogleAccountIdentity(tokenResult.accessToken);
  const meta: StoredDriveMeta = {
    connected: true,
    needsReauth: false,
    accountEmail: identity.email,
    accountName: identity.name,
    mode: "google-oauth",
    storageQuota: null,
    lastError: "",
  };
  writeLocalMeta(uid, meta);
  return meta;
}

export async function disconnectGoogleDriveAccount(uid: string): Promise<DriveConnectionState> {
  const token = readSessionToken(uid);
  if (token && !isDriveEmulatorSandboxMode()) {
    const revokeBody = new URLSearchParams({ token: token.accessToken });
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: revokeBody.toString(),
    }).catch(() => undefined);
  }
  const { disconnectAndroidGoogleDrive, isAndroidNative } = await import("../native/android");
  if (isAndroidNative()) {
    await disconnectAndroidGoogleDrive({ caduxUid: uid }).catch(() => undefined);
  }
  writeSessionToken(uid, null);
  writeLocalMeta(uid, null);
  return {
    connected: false,
    needsReauth: false,
    accountEmail: null,
    accountName: null,
    mode: isDriveEmulatorSandboxMode() ? "emulator-sandbox" : (getWebDriveClientId() ? "google-oauth" : "unconfigured"),
    storageQuota: null,
    lastError: "",
  };
}
