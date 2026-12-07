import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { LEGAL_DOCUMENTS, SUPPORT_PAGES, type PolicySlug } from "../domain/policies";
import { ROUTES } from "../routes";
import { Icon } from "../components/Icon";
import { ThemeButton } from "../components/ThemeButton";

const marketingNav = [
  ["About", ROUTES.about],
  ["Features", ROUTES.features],
  ["Security", ROUTES.security],
  ["FAQ", ROUTES.faq],
  ["Download", ROUTES.download],
  ["Contact", ROUTES.contact],
] as const;

function Brand({ footer = false }: { footer?: boolean }) {
  return (
    <Link className="brand" to="/" aria-label="Cadux home">
      <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="9.5" fill="#cdef6f" />
        <path d="M21.7 10.7a7 7 0 1 0 0 10.6" fill="none" stroke="#0a0a0d" strokeWidth="3.1" strokeLinecap="round" />
        <circle cx="22.7" cy="16" r="1.7" fill="#0a0a0d" />
      </svg>
      <span className="brand-word">cadux</span>
      {footer && <span className="sr-only">home</span>}
    </Link>
  );
}

function PublicHeader() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setOpen(false), [location.pathname]);

  return (
    <header className="site-header public-route-header">
      <div className="container header-inner">
        <Brand />
        <nav id="public-route-navigation" className={`public-route-nav${open ? " is-open" : ""}`} aria-label="Public website">
          {marketingNav.map(([label, route]) => <Link key={route} to={route} aria-current={location.pathname === route ? "page" : undefined}>{label}</Link>)}
          <div className="public-route-nav-actions">
            <Link className="btn btn--ghost btn--sm" to={ROUTES.login}>Sign In</Link>
            <Link className="btn btn--primary btn--sm" to={ROUTES.app}>Open Web App</Link>
          </div>
        </nav>
        <div className="public-header-actions">
          <ThemeButton compact />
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
  return (
    <footer className="site-footer public-route-footer">
      <div className="container">
        <div className="footer-top public-footer-top">
          <div className="footer-brand"><Brand footer /><p>A messaging project being built with care for privacy, clarity, and the people using it.</p></div>
          <nav className="footer-col" aria-label="Product pages">
            <h3>Cadux</h3>
            {marketingNav.map(([label, route]) => <Link key={route} to={route}>{label}</Link>)}
            <Link to={ROUTES.app}>Open Web App</Link>
          </nav>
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
          <Link className="back-top" to="/">Back to home <Icon name="arrow-right" /></Link>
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
        <PageIntro eyebrow="About Cadux" title={<>Messaging, made with <em>care.</em></>}>Cadux is an independent messaging project. The web application is being built in the open, and this site will keep its status clear as work continues.</PageIntro>
        <section className="public-content-card"><h2>Built in the open</h2><p>The promotional site and messaging application live in this repository. The messaging experience is still in development and requires Firebase configuration before sign-in can be used.</p><Link className="btn btn--primary" to={ROUTES.app}>Open Web App</Link></section>
      </>}
      {page === "features" && <>
        <PageIntro eyebrow="Product" title={<>A quieter way to <em>stay close.</em></>}>The web application is being developed around direct conversations, groups, thoughtful controls, and clear account settings.</PageIntro>
        <div className="public-card-grid">
          <article className="public-content-card"><h2>One-to-one and group conversations</h2><p>Firestore-backed messaging workflows are part of this web application build. The app remains unavailable until Firebase configuration is supplied.</p></article>
          <article className="public-content-card"><h2>Message controls</h2><p>Deletion and expiring-message controls are included in the application. Physical cleanup of expired records requires a Firestore TTL policy.</p></article>
          <article className="public-content-card"><h2>Files and mobile</h2><p>File sharing is disabled until Cloud Storage is enabled and secured. The native mobile application is coming soon.</p></article>
        </div>
      </>}
      {page === "security" && <>
        <PageIntro eyebrow="Security status" title={<>Security, in the <em>open.</em></>}>Cadux is being built with server-side message access. It does not use end-to-end encryption, and no zero-access claim is made.</PageIntro>
        <section className="public-content-card security-status-card">
          <h2>Current implementation limits</h2>
          <ul>
            <li>Firestore Rules enforce signed-in eligibility, policy acceptance, and conversation membership.</li>
            <li>Firestore's default encryption at rest is managed by Google. Application-level AES-256-GCM with Cloud KMS is not configured in this project yet.</li>
            <li>Firebase App Check client support is prepared, but its site key and enforcement are not configured.</li>
            <li>Cloud Functions, Cloud Storage, automated account deletion, and physical expiry cleanup are not enabled.</li>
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
        <PageIntro eyebrow="Questions" title={<>Good <em>questions.</em></>}>Product availability and security status will be updated as implementation and service setup are completed.</PageIntro>
        <div className="faq-list public-faq-list">
          <details open><summary>Can I use the messaging app now?</summary><div className="faq-answer"><p>The app source is in development. Google sign-in and Firestore require the web app configuration in `.env.local` and the registered domain setup.</p></div></details>
          <details><summary>Does Cadux use end-to-end encryption?</summary><div className="faq-answer"><p>No. Cadux is designed for server-side message access. Application-level AES-256-GCM and Cloud KMS are not yet configured.</p></div></details>
          <details><summary>Who can use Cadux?</summary><div className="faq-answer"><p>The app requires an adult age self-declaration and Terms acceptance. The date of birth is checked against the 18+ threshold, but Cadux does not independently verify identity or age.</p></div></details>
          <details><summary>Can I share files?</summary><div className="faq-answer"><p>Not yet. Cloud Storage is disabled, so the attachment control is unavailable.</p></div></details>
          <details><summary>Is there a mobile app?</summary><div className="faq-answer"><p>Mobile application coming soon. There are no store links yet.</p></div></details>
        </div>
      </>}
      {page === "contact" && <>
        <PageIntro eyebrow="Contact" title={<>We'd like to <em>hear from you.</em></>}>Contact details and external destinations will be added by the Cadux owner.</PageIntro>
        <section className="public-content-card"><h2>Contact placeholder</h2><p>[Contact address and instructions to be provided by the Cadux owner.]</p><p>For help pages, visit <Link to="/support">Support</Link>.</p></section>
      </>}
      {page === "download" && <>
        <PageIntro eyebrow="Get Cadux" title={<>Take Cadux <em>with you.</em></>}>The web application is being prepared. Native applications are not available for download yet.</PageIntro>
        <section className="public-content-card download-coming-soon"><span className="download-icon"><Icon name="phone" /></span><h2>Mobile application coming soon.</h2><p>We will add official store links here when native apps are released.</p><Link className="btn btn--primary" to={ROUTES.app}>Open Web App</Link><Link className="btn btn--ghost" to={ROUTES.login}>Sign In</Link></section>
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

export function PageMeta({ title }: { title: string }) {
  useEffect(() => { document.title = `${title} — Cadux`; }, [title]);
  return null;
}
