import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { LEGAL_DOCUMENTS, SUPPORT_PAGES, type PolicySlug } from "../domain/policies";
import { ROUTES } from "../routes";
import { Icon } from "../components/Icon";
import { isAndroidNative } from "../native/android";
import caduxLogo from "../../assets/cadux-logo.png";
import caduxScreenDesktop from "../../assets/cadux-screen-desktop.png";

const marketingNav = [
  ["About", ROUTES.about],
  ["Features", ROUTES.features],
  ["Security", ROUTES.security],
  ["FAQ", ROUTES.faq],
  ["Download", ROUTES.download],
  ["Contact", ROUTES.contact],
] as const;

function Brand({ footer = false }: { footer?: boolean }) {
  const androidApp = isAndroidNative();
  return (
    <Link className="brand" to={androidApp ? ROUTES.app : "/"} aria-label={androidApp ? "Cadux app" : "Cadux home"}>
      <img className="brand-logo-image" src={caduxLogo} alt="Cadux logo" />
      {!footer && <span className="brand-wordmark" aria-hidden="true">Cadux</span>}
      {footer && <span className="sr-only">home</span>}
    </Link>
  );
}

function PublicHeader() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const androidApp = isAndroidNative();
  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => {
    document.body.classList.toggle("nav-open", open);
    if (!open) return () => { document.body.classList.remove("nav-open"); };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    const onResize = () => { if (window.innerWidth > 900) setOpen(false); };
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.body.classList.remove("nav-open");
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  if (androidApp) {
    return (
      <header className="site-header public-route-header">
        <div className="container header-inner">
          <Brand />
          <div className="public-header-actions" style={{ marginLeft: "auto" }}>
            <Link className="btn btn--primary btn--sm" to={ROUTES.app}>Back to Cadux</Link>
          </div>
        </div>
      </header>
    );
  }

  return (
    <header className="site-header public-route-header">
      <div className="container header-inner">
        <Brand />
        <nav id="public-route-navigation" className={`public-route-nav${open ? " is-open" : ""}`} aria-label="Public website">
          {marketingNav.map(([label, route]) => <Link key={route} to={route} aria-current={location.pathname === route ? "page" : undefined}>{label}</Link>)}
          <div className="public-route-nav-actions">
            <Link className="btn btn--ghost btn--sm" to={ROUTES.login}>Sign In</Link>
            <Link className="btn btn--primary btn--sm" to={ROUTES.app}>Open Web App</Link>
            <a className="nav-github" href="https://github.com/CadenceaOfficial/cadux" target="_blank" rel="noopener">
              <Icon name="github" className="icon--fill" /> GitHub
            </a>
          </div>
        </nav>
        <div className="public-header-actions">
          <a className="icon-btn header-github" href="https://github.com/CadenceaOfficial/cadux" target="_blank" rel="noopener" aria-label="Cadux on GitHub" title="Cadux on GitHub">
            <Icon name="github" className="icon--fill" />
          </a>
          <Link className="btn btn--ghost btn--sm public-sign-in" to={ROUTES.login}>Sign In</Link>
          <Link className="btn btn--primary btn--sm public-open-app" to={ROUTES.app}>Open Web App</Link>
          <button
            className="menu-toggle public-menu-toggle"
            type="button"
            aria-expanded={open}
            aria-controls="public-route-navigation"
            aria-label={open ? "Close menu" : "Open menu"}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="menu-box" aria-hidden="true"><span /><span /><span /></span>
          </button>
        </div>
      </div>
    </header>
  );
}

function PublicFooter() {
  const androidApp = isAndroidNative();
  return (
    <footer className="site-footer public-route-footer">
      <div className="container">
        <div className="footer-top public-footer-top">
          <div className="footer-brand"><Brand footer /><p>A messaging project built in the open for web and Android, with honest product boundaries.</p></div>
          {!androidApp && (
            <nav className="footer-col" aria-label="Product pages">
              <h3>Cadux</h3>
              {marketingNav.map(([label, route]) => <Link key={route} to={route}>{label}</Link>)}
              <Link to={ROUTES.app}>Open Web App</Link>
              <Link to={ROUTES.login}>Sign In</Link>
            </nav>
          )}
          <nav className="footer-col" aria-label="Legal documents">
            <h3>Legal</h3>
            {Object.values(LEGAL_DOCUMENTS).map((policy) => <Link key={policy.slug} to={`/${policy.slug}`}>{policy.title}</Link>)}
          </nav>
          <nav className="footer-col" aria-label="Support pages">
            <h3>Support</h3>
            {Object.entries(SUPPORT_PAGES).map(([route, page]) => <Link key={route} to={route}>{page.title}</Link>)}
          </nav>
        </div>
        <div className="footer-bottom public-footer-bottom">
          <p>© <span>{new Date().getFullYear()}</span> Cadux</p>
          <Link className="back-top" to={androidApp ? ROUTES.app : "/"}>{androidApp ? "Back to Cadux" : "Back to home"} <Icon name="arrow-right" /></Link>
        </div>
      </div>
    </footer>
  );
}

function PublicLayout({ children, pageTitle }: { children: ReactNode; pageTitle: string }) {
  useEffect(() => {
    document.title = `${pageTitle} — Cadux`;
  }, [pageTitle]);
  return <div className="public-route-page"><PublicHeader /><main id="main" className="container public-route-main">{children}</main><PublicFooter /></div>;
}

function PageIntro({ eyebrow, title, children }: { eyebrow: string; title: ReactNode; children?: ReactNode }) {
  return <div className="public-page-intro"><p className="eyebrow">{eyebrow}</p><h1 className="section-title">{title}</h1>{children && <p className="section-sub">{children}</p>}</div>;
}

export function PublicPage({ page }: { page: "about" | "features" | "security" | "faq" | "contact" | "download" }) {
  const title = {
    about: "About Cadux", features: "Features", security: "Security", faq: "Frequently asked questions", contact: "Contact", download: "Download Cadux",
  }[page];

  return (
    <PublicLayout pageTitle={title}>
      {page === "about" && <>
        <PageIntro eyebrow="About Cadux" title={<>Messaging, made with <em>care.</em></>}>Cadux is an independent messaging project. The public website, Firebase-backed web app, and Android APK live together in one open-source repository.</PageIntro>
        <section className="public-content-card public-split-card">
          <div>
            <h2>Built in the open</h2>
            <p>The promotional site, React web application, Capacitor Android app, and Firestore Rules all live in this repository. The web app runs when Firebase configuration and authorized domains are ready; local development uses the documented environment template.</p>
            <div className="public-action-row">
              <Link className="btn btn--primary" to={ROUTES.app}>Open Web App</Link>
              <a className="btn btn--ghost" href="https://github.com/CadenceaOfficial/cadux" target="_blank" rel="noopener">View on GitHub</a>
            </div>
          </div>
          <div className="public-device-peek">
            <img src={caduxScreenDesktop} alt="Cadux desktop application interface" />
          </div>
        </section>
      </>}
      {page === "features" && <>
        <PageIntro eyebrow="Product" title={<>A quieter way to <em>stay close.</em></>}>The application brings together direct conversations, groups, WebRTC calls, Cadux Notes, and client-encrypted Google Drive backups.</PageIntro>
        <div className="public-card-grid">
          <article className="public-content-card"><h2>One-to-one &amp; group chats</h2><p>Firestore-backed messaging with unique normalized <code>@usernames</code>, quote replies, Sent/Seen read receipts, private per-chat nicknames, and personal or sender-only deletion.</p></article>
          <article className="public-content-card"><h2>WebRTC voice &amp; video</h2><p>Real-time peer-to-peer calling inside 1:1 conversations, Call History tracking, and high-priority FCM push wake-up with lock-screen call controls on Android.</p></article>
          <article className="public-content-card"><h2>Notes &amp; Drive backups</h2><p>Share 60-character color-themed Cadux Notes with peers, back up text history to your personal Google Drive with optional AES-256-GCM encryption, and know uploads stay disabled until Cloud Storage is configured.</p></article>
        </div>
      </>}
      {page === "security" && <>
        <PageIntro eyebrow="Security status" title={<>Security, in the <em>open.</em></>}>Cadux is being built with server-side message access. It does not use end-to-end encryption, and no zero-access claim is made.</PageIntro>
        <section className="public-content-card security-status-card">
          <h2>Current implementation limits</h2>
          <ul>
            <li>Firestore Rules enforce signed-in eligibility, 18+ self-declaration, immutable hashed Terms acceptance, and conversation membership.</li>
            <li>Firestore's default encryption at rest is managed by Google. Application-level AES-256-GCM with Cloud KMS is not configured for message bodies yet (Google Drive chat backups support optional client-side AES-256-GCM encryption).</li>
            <li>Firebase App Check client support is prepared, but its site key and enforcement are not configured.</li>
            <li>Cloud Storage file uploads, deployed Cloud Functions account deletion, and physical expiry TTL cleanup are not enabled in production.</li>
          </ul>
          <p>Do not treat this development build as an independent security audit or a guarantee of protection.</p>
        </section>
        <section className="legal-placeholder security-document-placeholder" aria-label="Security document placeholder">
          <p className="legal-placeholder-label">Security document placeholder — content pending</p>
          <p>{LEGAL_DOCUMENTS.security.content}</p>
          <p className="legal-version">Version: {LEGAL_DOCUMENTS.security.version}</p>
        </section>
      </>}
      {page === "faq" && <>
        <PageIntro eyebrow="Questions" title={<>Good <em>questions.</em></>}>The web app and Android APK releases are available today. These answers describe the services that are ready and the capabilities still awaiting setup.</PageIntro>
        <div className="faq-list public-faq-list">
          <details open><summary><span>Can I use the messaging app now?</span><span className="faq-plus" aria-hidden="true"><Icon name="plus" /></span></summary><div className="faq-answer"><p>Yes. Open the web app, sign in with Google, and complete the required adult onboarding and Terms acceptance. Local development still needs the Firebase web configuration in `.env.local`.</p></div></details>
          <details><summary><span>Does Cadux use end-to-end encryption?</span><span className="faq-plus" aria-hidden="true"><Icon name="plus" /></span></summary><div className="faq-answer"><p>No. Cadux is designed for server-side message access. Application-level AES-256-GCM and Cloud KMS are not yet configured for live message threads.</p></div></details>
          <details><summary><span>Who can use Cadux?</span><span className="faq-plus" aria-hidden="true"><Icon name="plus" /></span></summary><div className="faq-answer"><p>The app requires an adult age self-declaration and Terms acceptance. The date of birth is checked against the 18+ threshold, but Cadux does not independently verify identity or age.</p></div></details>
          <details><summary><span>Can I share files?</span><span className="faq-plus" aria-hidden="true"><Icon name="plus" /></span></summary><div className="faq-answer"><p>Not yet. Cloud Storage is disabled, so the attachment control is unavailable.</p></div></details>
          <details><summary><span>Where can I download Cadux for Android?</span><span className="faq-plus" aria-hidden="true"><Icon name="plus" /></span></summary><div className="faq-answer"><p>Signed Android APKs are published through <a href="https://github.com/CadenceaOfficial/cadux/releases/latest" target="_blank" rel="noopener">GitHub Releases</a>. Store listings (Google Play / App Store) are not published yet.</p></div></details>
        </div>
      </>}
      {page === "contact" && <>
        <PageIntro eyebrow="Contact" title={<>We'd like to <em>hear from you.</em></>}>Contact details and external destinations will be added by the Cadux owner.</PageIntro>
        <section className="public-content-card"><h2>Contact placeholder</h2><p>[Contact address and instructions to be provided by the Cadux owner.]</p><p>For help pages, visit <Link to="/support">Support</Link>.</p></section>
      </>}
      {page === "download" && <>
        <PageIntro eyebrow="Get Cadux" title={<>Take Cadux <em>with you.</em></>}>Open the web application directly in your browser or download the signed Android APK via GitHub Releases.</PageIntro>
        <div className="public-download-grid">
          <section className="public-content-card download-coming-soon">
            <span className="download-icon"><Icon name="globe" /></span>
            <h2>Cadux for Web</h2>
            <p>Full desktop and mobile browser interface backed by Google Sign-In and Firestore.</p>
            <div className="public-action-row">
              <Link className="btn btn--primary" to={ROUTES.app}>Open Web App</Link>
              <Link className="btn btn--ghost" to={ROUTES.login}>Sign In</Link>
            </div>
          </section>
          <section className="public-content-card download-coming-soon">
            <span className="download-icon"><Icon name="phone" /></span>
            <h2>Cadux for Android</h2>
            <p>Signed Android APK built from the Capacitor Android project, including incoming-call alerts and in-app release checking.</p>
            <div className="public-action-row">
              <a className="btn btn--primary" href="https://github.com/CadenceaOfficial/cadux/releases/latest" target="_blank" rel="noopener">Download Android APK</a>
              <a className="btn btn--ghost" href="https://github.com/CadenceaOfficial/cadux/releases" target="_blank" rel="noopener">All Releases</a>
            </div>
          </section>
        </div>
      </>}
    </PublicLayout>
  );
}

export function LegalPage() {
  const { pathname } = useLocation();
  const slug = pathname.replace(/^\/+|\/+$/g, "") as PolicySlug;
  const policy = LEGAL_DOCUMENTS[slug as PolicySlug];
  const title = policy?.title ?? "Document";
  return (
    <PublicLayout pageTitle={title}>
      <PageIntro eyebrow="Legal" title={title} />
      <section className="legal-placeholder" aria-live="polite">
        <p className="legal-placeholder-label">Placeholder — content pending</p>
        <p>{policy?.content ?? "[Document content to be provided by the Cadux owner.]"}</p>
        {policy && <p className="legal-version">Version: {policy.version}</p>}
      </section>
    </PublicLayout>
  );
}

export function SupportPage() {
  const location = useLocation();
  const page = SUPPORT_PAGES[location.pathname as keyof typeof SUPPORT_PAGES] ?? SUPPORT_PAGES["/support"];
  return (
    <PublicLayout pageTitle={page.title}>
      <PageIntro eyebrow="Support" title={page.title} />
      <section className="legal-placeholder"><p className="legal-placeholder-label">Placeholder — content pending</p><p>{page.content}</p></section>
      <p className="support-back"><Link to={ROUTES.home}>Back to Cadux home</Link></p>
    </PublicLayout>
  );
}

export function NotFoundPage() {
  return (
    <PublicLayout pageTitle="Page not found">
      <PageIntro eyebrow="Error 404" title={<>This page went <em>quiet.</em></>}><span>The address may have changed or the page is not available.</span></PageIntro>
      <Link className="btn btn--primary" to={ROUTES.home}>Back to Cadux</Link>
    </PublicLayout>
  );
}
