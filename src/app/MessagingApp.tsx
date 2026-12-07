import { useEffect, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AuthProvider, useAuth } from "../context/AuthContext";
import { useTheme } from "../context/ThemeContext";
import { getUserSettings } from "../firebase/firestore";
import { ROUTES } from "../routes";
import { ChatPage, LoginPage, OnboardingPage, ProfilePage, SettingsPage } from "./pages";
import { AppFrame } from "./AppFrame";
import { Spinner } from "../components/Spinner";

function AuthenticatedRoute({ children }: { children: ReactNode }) {
  const { user, accountStatus, accountError, firebaseAvailable } = useAuth();
  const location = useLocation();
  if (!firebaseAvailable || !user || accountStatus === "signed-out") {
    return <Navigate to={ROUTES.login} replace state={{ from: location.pathname }} />;
  }
  if (accountStatus === "loading") return <Spinner label="Checking your Cadux account" />;
  if (accountStatus === "needs-onboarding") return <Navigate to={ROUTES.onboarding} replace state={{ from: location.pathname }} />;
  if (accountStatus === "error") return <AppFrame><div className="app-notice app-notice--error" role="alert">{accountError}</div></AppFrame>;
  return <AppFrame>{children}</AppFrame>;
}

function OnboardingRoute() {
  const { user, accountStatus, firebaseAvailable } = useAuth();
  if (!firebaseAvailable || !user || accountStatus === "signed-out") return <Navigate to={ROUTES.login} replace />;
  if (accountStatus === "loading") return <Spinner label="Checking your Cadux account" />;
  if (accountStatus === "active") return <Navigate to={ROUTES.chat} replace />;
  if (accountStatus === "error") return <div className="app-public"><div className="app-notice app-notice--error" role="alert">We could not verify your account. Sign out and try again.</div></div>;
  return <OnboardingPage />;
}

function RootRedirect() {
  const { user, accountStatus, firebaseAvailable, accountError } = useAuth();
  if (!firebaseAvailable || !user || accountStatus === "signed-out") return <Navigate to={ROUTES.login} replace />;
  if (accountStatus === "loading") return <Spinner label="Checking your Cadux account" />;
  if (accountStatus === "error") return <AppFrame><div className="app-notice app-notice--error" role="alert">{accountError}</div></AppFrame>;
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
