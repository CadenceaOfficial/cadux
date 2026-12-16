import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { User } from "firebase/auth";
import { acceptanceDocumentId } from "../firebase/firestore";
import { observeAuth, signInWithGoogle, signOutCadux } from "../firebase/auth";
import { firebaseConfigError, firebaseReady, requireFirestore } from "../firebase/client";
import {
  getRecentConnectionDiagnostics,
  isOfflineBrowser,
  isTransientConnectionError,
  recordConnectionDiagnostic,
  refreshAuthTokenSafely,
  runWithConnectionRecovery,
  withConnectionTimeout,
  type ConnectionDiagnosticEntry,
} from "../firebase/connection";
import { doc, getDoc } from "firebase/firestore";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION } from "../domain/policies";
import { getCaduxAccountDeletionStatus } from "../firebase/account-deletion";
import {
  addAndroidFcmTokenListener,
  isAndroidNative,
  requestAndroidNotificationPermission,
} from "../native/android";
import {
  persistDevicePushToken,
  registerCurrentDevicePushToken,
  syncNativeCredentialsForUser,
  unregisterCurrentDevicePushToken,
} from "../notifications/messageNotifications";

export type AccountStatus = "loading" | "signed-out" | "needs-onboarding" | "needs-username" | "active" | "deletion-pending" | "error";

interface AuthContextValue {
  user: User | null;
  accountStatus: AccountStatus;
  accountError: string;
  isOnline: boolean;
  connectionDiagnostics: ConnectionDiagnosticEntry[];
  firebaseAvailable: boolean;
  configurationError: string | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  refreshAccount: () => Promise<AccountStatus>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const AUTH_INIT_TIMEOUT_MS = 10000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [accountStatus, setAccountStatus] = useState<AccountStatus>(firebaseReady ? "loading" : "signed-out");
  const [accountError, setAccountError] = useState("");
  const [isOnline, setIsOnline] = useState<boolean>(() => typeof navigator === "undefined" ? true : navigator.onLine !== false);
  const [connectionDiagnostics, setConnectionDiagnostics] = useState<ConnectionDiagnosticEntry[]>(() => getRecentConnectionDiagnostics());
  const currentUid = useRef<string | null>(null);
  const accountRequest = useRef(0);
  const activeAbort = useRef<AbortController | null>(null);
  const authResolvedRef = useRef(!firebaseReady);

  const loadAccount = useCallback(async (current: User): Promise<AccountStatus> => {
    activeAbort.current?.abort();
    const controller = new AbortController();
    activeAbort.current = controller;
    const requestId = ++accountRequest.current;
    setAccountStatus("loading");
    setAccountError("");

    try {
      const db = requireFirestore();
      // Serialize token check safely; avoid forcing network refresh when browser reports offline.
      await refreshAuthTokenSafely(current, { forceRefresh: false, signal: controller.signal });

      const offlineNow = isOfflineBrowser();
      const [privateUser, acceptance] = await runWithConnectionRecovery(
        async () => Promise.all([
          getDoc(doc(db, "user_private", current.uid)),
          getDoc(doc(db, "user_policy_acceptances", acceptanceDocumentId(current.uid))),
        ]),
        {
          stage: "account-check",
          maxAttempts: offlineNow ? 1 : 3,
          timeoutMs: 8500,
          baseDelayMs: 450,
          maxDelayMs: 3600,
          signal: controller.signal,
        },
      );

      const accepted = acceptance.exists()
        && acceptance.data().accepted === true
        && acceptance.data().policyVersion === TERMS_POLICY_VERSION
        && acceptance.data().policyHash === TERMS_POLICY_HASH;
      const eligible = privateUser.exists() && privateUser.data().adultSelfDeclaration === true;
      let nextStatus: AccountStatus = "needs-onboarding";

      if (accepted && eligible) {
        const profile = await runWithConnectionRecovery(
          async () => getDoc(doc(db, "profiles", current.uid)),
          {
            stage: "account-check",
            maxAttempts: offlineNow ? 1 : 3,
            timeoutMs: 7500,
            baseDelayMs: 400,
            maxDelayMs: 3000,
            signal: controller.signal,
          },
        );
        nextStatus = !profile.exists() || !profile.data().username ? "needs-username" : "active";
      }

      if (requestId === accountRequest.current && currentUid.current === current.uid) {
        setAccountStatus(nextStatus);
        setConnectionDiagnostics(getRecentConnectionDiagnostics());
        return nextStatus;
      }
      return currentUid.current ? "loading" : "signed-out";
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        return currentUid.current ? "loading" : "signed-out";
      }

      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (code.includes("permission-denied")) {
        try {
          const deletion = await withConnectionTimeout(
            getCaduxAccountDeletionStatus(),
            6000,
            "account-deletion-status",
            controller.signal,
          );
          if (deletion.pending) {
            if (requestId === accountRequest.current && currentUid.current === current.uid) {
              setAccountStatus("deletion-pending");
              setAccountError("This account deletion is incomplete. Resume the confirmed backend workflow to finish removing the account.");
              setConnectionDiagnostics(getRecentConnectionDiagnostics());
            }
            return "deletion-pending";
          }
        } catch {
          // Keep the normal Firestore diagnostic if the trusted status check is unavailable.
        }
      }

      const message = code.includes("permission-denied")
        ? "Cadux could not verify your account because Firestore denied the onboarding check. The current Firestore rules may need to be reviewed and deployed."
        : isOfflineBrowser()
          ? "You appear to be offline. Reconnect to the internet and retry verifying your account."
          : isTransientConnectionError(error)
            ? "Connection timed out while contacting Cadux servers. Check your connection and retry."
            : "Cadux could not verify your onboarding with Firestore. Check your connection and retry before continuing.";

      if (requestId === accountRequest.current && currentUid.current === current.uid) {
        setAccountStatus("error");
        setAccountError(message);
        setConnectionDiagnostics(getRecentConnectionDiagnostics());
      }
      return "error";
    }
  }, []);

  useEffect(() => {
    if (!firebaseReady) return;
    const authStart = typeof performance !== "undefined" ? performance.now() : 0;
    authResolvedRef.current = false;

    const authTimeout = window.setTimeout(() => {
      if (authResolvedRef.current) return;
      recordConnectionDiagnostic({
        stage: "auth-restore",
        status: "error",
        attempt: 1,
        durationMs: AUTH_INIT_TIMEOUT_MS,
        code: "cadux/auth-timeout",
        message: "Firebase session restoration did not finish in time.",
      });
      setAccountStatus("error");
      setAccountError("Starting Cadux took too long while restoring your session. Check your connection and retry.");
      setConnectionDiagnostics(getRecentConnectionDiagnostics());
    }, AUTH_INIT_TIMEOUT_MS);

    const unsubscribe = observeAuth((nextUser) => {
      authResolvedRef.current = true;
      window.clearTimeout(authTimeout);
      recordConnectionDiagnostic({
        stage: "auth-restore",
        status: "ok",
        attempt: 1,
        durationMs: Math.round((typeof performance !== "undefined" ? performance.now() : 0) - authStart),
      });
      currentUid.current = nextUser?.uid ?? null;
      accountRequest.current += 1;
      setUser(nextUser);
      if (nextUser) void loadAccount(nextUser);
      else {
        activeAbort.current?.abort();
        setAccountStatus("signed-out");
        setAccountError("");
        setConnectionDiagnostics(getRecentConnectionDiagnostics());
      }
    }, (error) => {
      authResolvedRef.current = true;
      window.clearTimeout(authTimeout);
      recordConnectionDiagnostic({
        stage: "auth-restore",
        status: "error",
        attempt: 1,
        durationMs: Math.round((typeof performance !== "undefined" ? performance.now() : 0) - authStart),
        code: "auth-observer-error",
        message: error.message,
      });
      currentUid.current = null;
      accountRequest.current += 1;
      setAccountStatus("error");
      setAccountError("Cadux could not restore your Firebase sign-in session. Reload the page or sign in again.");
      setConnectionDiagnostics(getRecentConnectionDiagnostics());
    });

    return () => {
      window.clearTimeout(authTimeout);
      activeAbort.current?.abort();
      unsubscribe();
    };
  }, [loadAccount]);

  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      if (user && accountStatus === "error") {
        void loadAccount(user);
      }
    };
    const onOffline = () => setIsOnline(false);
    const onResume = () => {
      setIsOnline(typeof navigator === "undefined" ? true : navigator.onLine !== false);
      if (user && accountStatus === "error") {
        void loadAccount(user);
      }
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("cadux:app-resume", onResume);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("cadux:app-resume", onResume);
    };
  }, [user, accountStatus, loadAccount]);

  useEffect(() => {
    if (!user || accountStatus !== "active") return undefined;
    let active = true;
    let tokenListener: { remove: () => Promise<void> } | null = null;
    const uid = user.uid;

    const syncPushSession = () => {
      void syncNativeCredentialsForUser(user);
      void registerCurrentDevicePushToken(uid).catch(() => undefined);
    };

    syncPushSession();
    if (isAndroidNative()) {
      void requestAndroidNotificationPermission();
      void addAndroidFcmTokenListener(({ token, previousToken }) => {
        if (!active || !token) return;
        void persistDevicePushToken(uid, token, "android", previousToken).catch(() => undefined);
      }).then((handle) => {
        if (!active) void handle?.remove().catch(() => undefined);
        else tokenListener = handle;
      });
    }

    const onResume = () => {
      if (active) {
        void syncNativeCredentialsForUser(user);
      }
    };
    window.addEventListener("cadux:app-resume", onResume);

    return () => {
      active = false;
      window.removeEventListener("cadux:app-resume", onResume);
      void tokenListener?.remove().catch(() => undefined);
    };
  }, [user, user?.uid, user?.refreshToken, accountStatus]);

  const signIn = useCallback(async () => {
    await signInWithGoogle();
  }, []);

  const signOut = useCallback(async () => {
    activeAbort.current?.abort();
    const uidToClean = currentUid.current ?? user?.uid ?? null;
    await unregisterCurrentDevicePushToken(uidToClean).catch(() => undefined);
    await signOutCadux();
  }, [user?.uid]);

  const refreshAccount = useCallback(async (): Promise<AccountStatus> => {
    if (user) return loadAccount(user);
    return "signed-out";
  }, [loadAccount, user]);

  const value = useMemo(() => ({
    user,
    accountStatus,
    accountError,
    isOnline,
    connectionDiagnostics,
    firebaseAvailable: firebaseReady,
    configurationError: firebaseConfigError,
    signIn,
    signOut,
    refreshAccount,
  }), [user, accountStatus, accountError, isOnline, connectionDiagnostics, signIn, signOut, refreshAccount]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider.");
  return value;
}
