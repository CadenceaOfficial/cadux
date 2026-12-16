import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { ROUTES } from "./routes";
import { LegalPage, NotFoundPage, PublicPage, SupportPage } from "./pages/PublicPages";
import { CaduxLoader } from "./components/CaduxLoader";
import { AndroidUpdateBanner } from "./components/AndroidUpdateBanner";
import { CallOverlay } from "./components/CallOverlay";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { CallProvider } from "./context/CallContext";
import { isAndroidNative } from "./native/android";

const MessagingApp = lazy(() => import("./app/MessagingApp"));

function CaduxCallSurface() {
  const { user, accountStatus } = useAuth();
  const location = useLocation();
  if (!user || accountStatus !== "active") {
    return null;
  }
  const isAppRoute = location.pathname === ROUTES.app || location.pathname.startsWith(`${ROUTES.app}/`);
  return <CallOverlay publicRoute={!isAppRoute} />;
}

function AppRouter() {
  return (
    <Routes>
      {isAndroidNative() ? (
        <Route path="/" element={<Navigate to={ROUTES.app} replace />} />
      ) : (
        <>
          <Route path={ROUTES.about} element={<PublicPage page="about" />} />
          <Route path={ROUTES.features} element={<PublicPage page="features" />} />
          <Route path={ROUTES.security} element={<PublicPage page="security" />} />
          <Route path={ROUTES.faq} element={<PublicPage page="faq" />} />
          <Route path={ROUTES.contact} element={<PublicPage page="contact" />} />
          <Route path={ROUTES.download} element={<PublicPage page="download" />} />
        </>
      )}

      <Route path="/terms" element={<LegalPage />} />
      <Route path="/privacy-policy" element={<LegalPage />} />
      <Route path="/age-restriction" element={<LegalPage />} />
      <Route path="/acceptable-use" element={<LegalPage />} />
      <Route path="/community-guidelines" element={<LegalPage />} />
      <Route path="/grievance-redressal" element={<LegalPage />} />
      <Route path="/account-deletion" element={<LegalPage />} />
      <Route path="/data-retention" element={<LegalPage />} />
      <Route path="/legal-requests" element={<LegalPage />} />
      <Route path="/cookie-policy" element={<LegalPage />} />
      <Route path="/support" element={<SupportPage />} />
      <Route path="/support/help" element={<SupportPage />} />
      <Route path="/support/report-a-problem" element={<SupportPage />} />
      <Route path="/support/safety" element={<SupportPage />} />

      <Route path="/app/*" element={<Suspense fallback={<CaduxLoader label="Opening Cadux messaging" fullScreen />}><MessagingApp /></Suspense>} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <CallProvider>
        <AppRouter />
        <CaduxCallSurface />
        <AndroidUpdateBanner />
      </CallProvider>
    </AuthProvider>
  );
}
