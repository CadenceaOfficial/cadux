import { useEffect, useState, type ReactNode } from "react";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "../context/AuthContext";
import { useTheme } from "../context/ThemeContext";
import { getUserSettings } from "../firebase/firestore";
import { ROUTES } from "../routes";
import { ChatPage, LoginPage, OnboardingPage, ProfilePage, SettingsPage } from "./pages";
import { AppFrame } from "./AppFrame";
import { Spinner } from "../components/Spinner";

function AccountCheckError() {
  const { accountError, refreshAccount, signOut, user } = useAuth();
  const [checking, setChecking] = useState(false);
  const [retryError, setRetryError] = useState("");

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
        <p>{accountError || "Cadux could not verify this account."}</p>
        {retryError && <p>{retryError}</p>}
        <div className="account-error-actions">
          {user && <button className="btn btn--ghost" type="button" onClick={() => void retry()} disabled={checking}>{checking ? "Checking…" : "Retry account check"}</button>}
          {user ? <button className="btn btn--ghost" type="button" onClick={() => void leaveAccount()}>Sign out</button> : <Link className="btn btn--ghost" to={ROUTES.login}>Return to sign in</Link>}
        </div>
      </section>
    </AppFrame>
  );
}

function AuthenticatedRoute({ children }: { children: ReactNode }) {
  const { user, accountStatus, firebaseAvailable } = useAuth();
  const location = useLocation();
  if (accountStatus === "loading") return <Spinner label="Checking your Cadux account" />;
  if (!firebaseAvailable || !user || accountStatus === "signed-out") {
    return <Navigate to={ROUTES.login} replace state={{ from: location.pathname }} />;
  }
  if (accountStatus === "needs-onboarding") return <Navigate to={ROUTES.onboarding} replace state={{ from: location.pathname }} />;
  if (accountStatus === "error") return <AccountCheckError />;
  return <AppFrame>{children}</AppFrame>;
}

function OnboardingRoute() {
  const { user, accountStatus, firebaseAvailable, accountError, refreshAccount, signOut } = useAuth();
  if (accountStatus === "loading") return <Spinner label="Checking your Cadux account" />;
  if (!firebaseAvailable || !user || accountStatus === "signed-out") return <Navigate to={ROUTES.login} replace />;
  if (accountStatus === "active") return <Navigate to={ROUTES.chat} replace />;
  if (accountStatus === "error") return <main className="app-public"><section className="app-notice app-notice--error" role="alert"><p>{accountError}</p><button className="btn btn--ghost" type="button" onClick={() => void refreshAccount()}>Retry account check</button><button className="btn btn--ghost" type="button" onClick={() => void signOut()}>Sign out</button></section></main>;
  return <OnboardingPage />;
}

function RootRedirect() {
  const { user, accountStatus, firebaseAvailable } = useAuth();
  if (accountStatus === "loading") return <Spinner label="Checking your Cadux account" />;
  if (!firebaseAvailable || !user || accountStatus === "signed-out") return <Navigate to={ROUTES.login} replace />;
  if (accountStatus === "error") return <AccountCheckError />;
  return <Navigate to={accountStatus === "active" ? ROUTES.chat : ROUTES.onboarding} replace />;
}

function ThemePreferenceSync() {
  const { user, accountStatus } = useAuth();
  const { setTheme } = useTheme();

  useEffect(() => {
    let cancelled = false;
    if (!user || accountStatus !== "active") return () => { cancelled = true; };
    void getUserSettings(user.uid).then((settings) => {
      if (!cancelled && settings?.theme) setTheme(settings.theme);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [user, accountStatus, setTheme]);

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
  return <AuthProvider><MessagingRoutes /></AuthProvider>;
}
