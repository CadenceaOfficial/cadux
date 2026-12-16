import { useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useTheme } from "../context/ThemeContext";
import { getUserSettings } from "../firebase/firestore";
import { ROUTES } from "../routes";
import { ChatPage, LoginPage, OnboardingPage, ProfilePage, SettingsPage } from "./pages";
import { AppFrame } from "./AppFrame";
import { CaduxLoader } from "../components/CaduxLoader";
import { reauthenticateWithGoogle } from "../firebase/auth";
import { deleteCaduxAccount } from "../firebase/account-deletion";

function AccountCheckError() {
  const { accountError, connectionDiagnostics, isOnline, refreshAccount, signOut, user } = useAuth();
  const [checking, setChecking] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  async function retry() {
    setChecking(true);
    setRetryError("");
    try {
      await refreshAccount();
    } catch {
      setRetryError("The account check could not be retried. Reload Cadux or sign in again.");
    } finally {
      setChecking(false);
    }
  }

  async function leaveAccount() {
    try {
      await signOut();
    } catch {
      setRetryError("Cadux could not end this session. Reload the page to return to sign-in.");
    }
  }

  return (
    <AppFrame>
      <section className="app-notice app-notice--error" role="alert">
        <h2>{isOnline ? "Connection check interrupted" : "You appear to be offline"}</h2>
        <p>{accountError || "Cadux could not verify this account."}</p>
        {retryError && <p>{retryError}</p>}
        <div className="account-error-actions">
          {user && <button className="btn btn--primary" type="button" onClick={() => void retry()} disabled={checking}>{checking ? "Checking…" : "Retry account check"}</button>}
          {!user && <button className="btn btn--primary" type="button" onClick={() => window.location.reload()}>Reload Cadux</button>}
          {user ? <button className="btn btn--ghost" type="button" onClick={() => void leaveAccount()}>Sign out</button> : <Link className="btn btn--ghost" to={ROUTES.login}>Return to sign in</Link>}
          {connectionDiagnostics.length > 0 && (
            <button
              className="btn btn--ghost"
              type="button"
              onClick={() => setShowDiagnostics((value) => !value)}
              aria-expanded={showDiagnostics}
            >
              {showDiagnostics ? "Hide diagnostics" : "Connection details"}
            </button>
          )}
        </div>
        {showDiagnostics && connectionDiagnostics.length > 0 && (
          <ul className="connection-diagnostics-list" aria-label="Connection diagnostics">
            {connectionDiagnostics.slice(-6).map((entry, idx) => (
              <li key={`${entry.timestamp}-${entry.stage}-${idx}`}>
                <code>{entry.stage}</code> · {entry.status} (attempt {entry.attempt}, {entry.durationMs}ms{entry.code ? `, ${entry.code}` : ""})
              </li>
            ))}
          </ul>
        )}
      </section>
    </AppFrame>
  );
}

function AccountDeletionRecovery() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function resumeDeletion() {
    if (!user || busy || !window.confirm("A deletion request for this account is already in progress. Reauthenticate to resume and finish it?")) return;
    setBusy(true);
    setError("");
    try {
      await reauthenticateWithGoogle(user);
      await deleteCaduxAccount();
      try { localStorage.removeItem("cadux-theme"); } catch { /* The backend deletion has completed. */ }
      await signOut();
      navigate(ROUTES.login, { replace: true, state: { accountDeleted: true } });
    } catch {
      setError("Cadux could not confirm that deletion finished. Your account remains blocked; try resuming again or sign out.");
    } finally {
      setBusy(false);
    }
  }

  return <AppFrame><section className="app-notice app-notice--error" role="alert"><h1>Account deletion is in progress</h1><p>Your account is blocked while the trusted service completes the deletion. Reauthenticate to resume the same safe, retryable process.</p>{error && <p>{error}</p>}<div className="account-error-actions"><button className="btn btn--danger" type="button" onClick={() => void resumeDeletion()} disabled={busy}>{busy ? "Resuming deletion…" : "Resume account deletion"}</button><button className="btn btn--ghost" type="button" onClick={() => void signOut()}>Sign out</button></div></section></AppFrame>;
}

function AuthenticatedRoute({ children }: { children: ReactNode }) {
  const { user, accountStatus, firebaseAvailable } = useAuth();
  const location = useLocation();
  if (accountStatus === "loading") return <CaduxLoader label="Checking your Cadux account" fullScreen />;
  if (!firebaseAvailable || !user || accountStatus === "signed-out") {
    return <Navigate to={ROUTES.login} replace state={{ from: location.pathname }} />;
  }
  if (accountStatus === "deletion-pending") return <AccountDeletionRecovery />;
  if (accountStatus === "needs-onboarding" || accountStatus === "needs-username") return <Navigate to={ROUTES.onboarding} replace state={{ from: location.pathname }} />;
  if (accountStatus === "error") return <AccountCheckError />;
  return <AppFrame>{children}</AppFrame>;
}

function OnboardingRoute() {
  const { user, accountStatus, firebaseAvailable, accountError, refreshAccount, signOut } = useAuth();
  if (accountStatus === "loading") return <CaduxLoader label="Checking your Cadux account" fullScreen />;
  if (!firebaseAvailable || !user || accountStatus === "signed-out") return <Navigate to={ROUTES.login} replace />;
  if (accountStatus === "deletion-pending") return <Navigate to={ROUTES.chat} replace />;
  if (accountStatus === "active") return <Navigate to={ROUTES.chat} replace />;
  if (accountStatus === "error") return <main className="app-public"><section className="app-notice app-notice--error" role="alert"><p>{accountError}</p><button className="btn btn--ghost" type="button" onClick={() => void refreshAccount()}>Retry account check</button><button className="btn btn--ghost" type="button" onClick={() => void signOut()}>Sign out</button></section></main>;
  return <OnboardingPage usernameOnly={accountStatus === "needs-username"} />;
}

function RootRedirect() {
  const { user, accountStatus, firebaseAvailable } = useAuth();
  if (accountStatus === "loading") return <CaduxLoader label="Checking your Cadux account" fullScreen />;
  if (!firebaseAvailable || !user || accountStatus === "signed-out") return <Navigate to={ROUTES.login} replace />;
  if (accountStatus === "error") return <AccountCheckError />;
  return <Navigate to={accountStatus === "active" || accountStatus === "deletion-pending" ? ROUTES.chat : ROUTES.onboarding} replace />;
}

function ThemePreferenceSync() {
  const { user, accountStatus } = useAuth();
  const { getThemeChangeVersion, setAccountTheme, resetToSystemTheme } = useTheme();

  useEffect(() => {
    let cancelled = false;
    if (!user) return () => { cancelled = true; };
    resetToSystemTheme();
    if (accountStatus !== "active") return () => { cancelled = true; };
    const requestedThemeChangeVersion = getThemeChangeVersion();
    void getUserSettings(user.uid).then((settings) => {
      if (!cancelled && settings?.theme) setAccountTheme(settings.theme, requestedThemeChangeVersion);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [user?.uid, accountStatus, getThemeChangeVersion, setAccountTheme, resetToSystemTheme]);

  return null;
}

function MessagingRoutes() {
  const location = useLocation();
  useEffect(() => {
    const pageTitles: Record<string, string> = {
      "/app/login": "Sign In",
      "/app/onboarding": "Onboarding",
      "/app/chat": "Messages",
      "/app/settings": "Settings",
      "/app/profile": "Profile",
    };
    const matched = Object.keys(pageTitles).find((route) => location.pathname === route || location.pathname.startsWith(`${route}/`));
    document.title = `${pageTitles[matched ?? ""] ?? "Cadux"} — Cadux`;
  }, [location.pathname]);

  return (
    <>
      <ThemePreferenceSync />
      <Routes>
        <Route index element={<RootRedirect />} />
        <Route path="login" element={<LoginPage />} />
        <Route path="onboarding" element={<OnboardingRoute />} />
        <Route path="chat" element={<AuthenticatedRoute><ChatPage /></AuthenticatedRoute>} />
        <Route path="chat/:conversationId" element={<AuthenticatedRoute><ChatPage /></AuthenticatedRoute>} />
        <Route path="settings" element={<AuthenticatedRoute><SettingsPage /></AuthenticatedRoute>} />
        <Route path="profile" element={<AuthenticatedRoute><ProfilePage /></AuthenticatedRoute>} />
        <Route path="*" element={<RootRedirect />} />
      </Routes>
    </>
  );
}

export default function MessagingApp() {
  return <MessagingRoutes />;
}
