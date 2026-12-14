import { lazy, Suspense, useEffect } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { ROUTES } from "./routes";
import { LegalPage, NotFoundPage, PublicPage, SupportPage } from "./pages/PublicPages";
import { Spinner } from "./components/Spinner";
import { AndroidUpdateBanner } from "./components/AndroidUpdateBanner";
import { isAndroidNative } from "./native/android";

const MessagingApp = lazy(() => import("./app/MessagingApp"));

function AppRouter() {
  const location = useLocation();

  useEffect(() => {
    if (location.pathname.startsWith("/app")) return;
    const pageTitles: Record<string, string> = {
      "/about": "About Cadux",
      "/features": "Features",
      "/security": "Security",
      "/faq": "Frequently asked questions",
      "/contact": "Contact",
      "/download": "Download Cadux",
    };
    const title = pageTitles[location.pathname];
    if (title) document.title = `${title} — Cadux`;
  }, [location.pathname]);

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

      <Route path="/app/*" element={<Suspense fallback={<Spinner label="Opening Cadux messaging" />}><MessagingApp /></Suspense>} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}

export default function App() {
  return (
    <>
      <AppRouter />
      <AndroidUpdateBanner />
    </>
  );
}
