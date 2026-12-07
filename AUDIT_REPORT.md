# Cadux Baseline Audit Report

**Date:** 2026-12-07
**Scope:** Read-only investigation before web application integration
**Repository state:** `main` at `9a55eb9`; working tree was clean at inspection time.

## Executive summary

This repository currently contains only the Cadux promotional website. It is a dependency-free static site built from hand-written HTML, CSS, and JavaScript and deployed by GitHub Actions to GitHub Pages. The chat interface in the screenshots resembles the existing homepage's interactive preview, which is local demo content rather than a messaging application.

There is no application backend, Firebase configuration, authentication, authorization, persistent messaging, legal acceptance flow, account system, upload service, or server-side API in this checkout. The requested authenticated messaging product cannot be safely represented as working until the missing product specification, Firebase project, and deployment target are supplied or confirmed.

No application code was changed during this baseline investigation.

## Prioritized findings

### P0 — The authenticated messaging application does not exist in this repository

- **Evidence:** No app routes, package manifest, Firebase configuration, server functions, Firestore/Storage rules, authentication SDK, or backend API were found. `README.md` and `SECURITY.md` both describe this repository as the marketing website only.
- **Impact:** Authentication, age eligibility, policy acceptance, conversations, groups, files, deletion, retention, and account deletion cannot currently be enforced or provided. Adding only a visual chat shell would create a misleading and bypassable imitation.
- **Action:** Implement the app only after confirming the referenced main development specification, a shared Firebase project/test environment, and the deployment target. Security rules must be designed and tested before exposing user data.

### P1 — Public copy presents planned product/security features as available

- **Evidence:** `index.html` claims end-to-end encryption, local private keys, calls, Android and web availability, synced conversations, and successful local security checks. The download cards point to a release page and `app.cadux.chat`. `README.md` and `SECURITY.md` state that app features, audits, binaries, and release links are placeholders and that no messenger client exists here.
- **Impact:** Visitors could rely on security and availability claims that this repository cannot verify.
- **Action:** Reconcile the public copy with verified implementation status before connecting a sign-in button or treating any security statement as a product guarantee. Preserve the current visual identity and animations while correcting only unsupported claims.

### P1 — The current deployment does not match the requested root-domain route structure

- **Evidence:** `.github/workflows/pages.yml` publishes a static artifact to GitHub Pages. `index.html`, `site.webmanifest`, `sitemap.xml`, `robots.txt`, and `404.html` use the project-site path `/cadux/` and the URL `https://cadenceaofficial.github.io/cadux/`. There is no `CNAME` file or app build/deploy step.
- **Impact:** Root paths such as `/app` and `/terms` on `cadux.com` are not currently served by this deployment. GitHub Pages also does not let this workflow configure response headers such as HSTS or a server-enforced CSP.
- **Action:** Confirm the intended production host/domain and whether it is already connected to GitHub Pages or Firebase Hosting before changing deployment behavior. A same-origin app and marketing site can then be routed deliberately.

### P1 — No backend security boundary or data isolation exists

- **Evidence:** No Firebase project/configuration, Firestore or Storage rules, database, session service, or server-side permission checks were found. No deployment environment variables with Cadux/Firebase/Google application prefixes and no `.env*`, `firebase.json`, or rules files were found in this checkout.
- **Impact:** User-specific data isolation, admin permissions, age checks, acceptance records, rate limits, and private file access cannot be assessed or enforced today.
- **Action:** Define the shared Firebase data model and least-privilege rules before adding app reads/writes. Use a non-production test project or emulator for controlled testing.

### P2 — Legal, contact, and support routes are absent

- **Evidence:** Current navigation points to homepage fragments. There are no `/about`, `/contact`, `/support/*`, or legal document pages/routes. The footer links the repository security policy and license, not shared product legal documents.
- **Impact:** The requested shared policy version source and Terms acceptance flow have no current implementation.
- **Action:** Add one route/version registry and placeholder-only document pages after the root routing strategy is settled; keep the actual policy text and external destinations empty as requested.

### P2 — Browser security headers are not configured

- **Evidence:** No Content Security Policy or other security-header configuration is present. The deployment workflow only copies static files. GitHub Pages cannot set response headers from this workflow.
- **Impact:** The current static page has no explicit CSP, HSTS, or frame/content-type/referrer policy response headers. A future Firebase client will also need a reviewed CSP allowlist.
- **Action:** Choose a hosting layer that can enforce production headers, or document the limitations if GitHub Pages remains the host. Keep local development usable.

### P3 — Automated verification and dependency audit tooling are absent

- **Evidence:** No package manifest, test suite, type checker, linter, browser automation configuration, or dependency lockfile is present. The project has no runtime package dependencies. `gitleaks` and `trufflehog` are not installed in this environment.
- **Impact:** There is no existing automated regression or responsive verification pipeline for an app integration.
- **Action:** Select lightweight verification tooling with the app architecture. Do not add dependencies until the architecture is confirmed.

## Existing-site security observations

- The site has no backend endpoints, network API calls, authentication cookies, file upload handling, or server-side form processing; SQL injection, CSRF, SSRF, authorization, and upload checks are therefore not applicable to the current static site.
- The single message form is explicitly a local preview. User text is HTML-escaped before the preview constructs markup; the only persistent browser value is the visual theme in `localStorage`.
- Current UI controls for attachments, calls, and other app actions are decorative preview elements, not working product features.
- A static internal-link/fragment scan found no missing local targets in `index.html`.
- A targeted pattern scan across reachable Git history found no matches for common AWS access key, Google API key, GitHub token, private-key header, or Firebase service-account patterns. This is not a substitute for a dedicated secret scanner or provider-side credential review.

## Existing-site quality and responsive observations

- The promotional website has a distinctive dark/light theme, self-hosted fonts and icon assets, animated hero, mobile menu, reduced-motion handling, product sections, FAQ, and an interactive preview. These are identified for preservation.
- CSS has responsive breakpoints at 1180, 1020, 900, 760, 640, and 420 pixels.
- No browser-based layout inspection was performed in this read-only baseline. The page sets `overflow-x: hidden` on `body`, so actual overflow still needs to be checked rather than inferred from the stylesheet.
- The existing 404 page and web manifest are tied to `/cadux/` and will need routing updates if the site moves to a custom root domain.

## Unresolved prerequisites

1. The referenced main Cadux development specification is not present in the repository; the user-provided route and feature outline is the only app specification available here.
2. No shared Firebase project or Firebase web configuration is available in the repository or application environment.
3. The requested `cadux.com` host is not configured in this repository; the current deployment is the GitHub Pages project site.
4. Production legal document content and external destinations are intentionally unspecified and must remain empty placeholders.

## Verification performed

- Enumerated all 26 project files and reviewed the text sources, documentation, and deployment configuration; binary assets were inventoried but not byte-for-byte audited.
- Reviewed the reachable Git history for tracked content relevant to this checkout.
- Checked Git status, deployment workflow, route/link targets, forms and controls, browser storage, DOM rendering, API/network primitives, environment/config file names, responsive CSS breakpoints, and a targeted secret-pattern set.
- No code or deployment changes were made. No tests or browser viewport checks were run because this was the pre-change investigation phase.

## Approval and change-control notes

- No production data, infrastructure, domain configuration, credentials, or external integrations were changed.
- Do not add production auth/rules or deploy until the Firebase project/test environment and hosting target are confirmed.

---

## Implementation update — 2026-12-07

The sections above record the accurate pre-change baseline. The full development master prompt was subsequently supplied in chat and is the implementation specification for this update. The following records the work completed on `feature/cadux-messaging-app` and the checks actually run after implementation.

### Implemented and verified locally

- Kept the original promotional homepage in `index.html`, along with its existing styling, scripts, icons, fonts, animations, theme behavior, and preview. Removed unsupported live-product, security, encryption, and download claims where they conflicted with the implemented state.
- Added a separate React/TypeScript route shell for public product pages, shared legal/support pages, and `/app/*`. Firebase client code is lazy-loaded only on application routes. Public routes remain accessible without sign-in.
- Added Firebase client initialization from public `VITE_*` settings, Google popup sign-in, onboarding and Firestore services. An unconfigured client fails closed: app routes return to login and sign-in remains unavailable with a clear setup message.
- Added Firestore Rules with default-deny behavior, user ownership checks, age/Terms checks for sensitive writes, immutable policy acceptance records, conversation membership checks, message field constraints, message update denial, and safe latest-message preview consistency.
- Added rule emulator tests, route and responsive browser tests, CSP/security header checks against the Hosting emulator, and documentation for unfinished service setup.
- Preserved the original GitHub Pages workflow. Added Firebase Hosting rewrites and headers as configuration only; nothing was deployed.
- Fixed one issue discovered by the Hosting browser run: the original marketing `.btn` display rule overrode mobile header CTA hiding, pushing the menu button partly outside the viewport. The mobile public menu now includes Sign In and Open Web App, and a regression check verifies the button fits and both links resolve.

### Findings and severity after implementation

- **High release blocker — production Firebase integration is not verified.** The registered Firebase web configuration was not present in this checkout. Real Google OAuth, authorized domains, production Rules/indexes, and App Check enforcement have not been exercised or deployed. Production data must not be used until these are configured and reviewed.
- **High requirement gap — server-side message encryption is not implemented.** Message bodies are stored as readable Firestore fields. No AES-GCM service or KMS key management exists. Authorized Firebase service operations and project administrators can read content; the app makes no end-to-end or application-encryption claim.
- **High legal readiness blocker — policies remain placeholders.** Onboarding can record acceptance of the exact Terms placeholder. Replace the Terms body/version/hash and review consent history before production onboarding.
- **Medium — age assurance is self-declared.** Firestore Rules enforce a date-based 18+ threshold but cannot independently verify identity or age.
- **Medium — abuse and lifecycle services remain incomplete.** Application rate limits, bot defenses, automated expiry cleanup, trusted account deletion, administrative audit logging, backups, and restore testing are not configured.
- **Hosting blocker — production routing remains unresolved.** Existing GitHub Pages settings/workflow were intentionally not changed and do not publish `/app` or Firebase Hosting headers. The prepared Hosting config needs an approved host/domain and deployment plan.
- **Not implemented — actual uploads.** Cloud Storage was unavailable and no fake upload flow was added. Cloud Functions, KMS, and production App Check setup are also deferred.

### Verification results

- `npm run test:all` — passed: TypeScript typecheck; 3 unit files / 6 tests; Firestore Rules emulator / 7 tests; Hosting emulator Playwright / 5 tests.
- Responsive checks covered marketing/public/login at 320×568, 375×812, 430×932, 768×1024, 1024×1366, 1366×768, 1440×900, and 1920×1080. The mobile menu button fit in the 375px viewport and its app links were checked.
- Hosting emulator response checks passed for CSP, HSTS, frame, content-type, and referrer headers. This does not validate production hosting behavior.
- `npm audit --audit-level=moderate` — 0 reported vulnerabilities.
- `git diff --check` — passed.
- Production build — passed with warnings: the messaging chunk is about 603 kB minified, and React Router module-level `use client` directive notices were emitted. Static marketing scripts remain separate, non-module scripts by design.
- Real Google authentication, production Firestore, App Check, Cloud Storage, Functions, KMS, production header behavior, backup/restore, and account deletion remain untested.

### Change control

- The implementation is on `feature/cadux-messaging-app`; the user has authorized committing and pushing this branch.
- No merge, deployment, Firebase service change, production data access, credential rotation, or GitHub Pages configuration change occurred.
- Production enablement requires the Firebase client settings, final Terms/policies, host/domain choice, Rules review/deployment, and service setup listed in `PROJECT_STATUS.md`, `SECURITY.md`, and `README.md`.

---

## Promotional app-entry repair — 2026-12-07

The user reported that the Web App CTA on the live promotional site did not open the messaging application. Inspection verified that the live GitHub Pages homepage was still the pre-integration `main` copy: it contained no app CTA, and `/cadux/app` returned HTTP 404. The feature branch CTA was already linked to a correct relative `app` path; the underlying problem was that the Pages workflow only copied static files and never built or published the React application.

With the user's explicit approval to update GitHub Pages and publish, the feature branch was updated to:

- Build the full site with Vite using `/cadux/` as its base path.
- Publish route-directory app shells for static routes and a 404 fallback for dynamic `/app/*` paths.
- Include the Firebase web app's public client settings as GitHub repository Actions variables, with a build-time project-ID check. No service account or private key is used.
- Keep app CSS within the Vite bundle so the published login page receives its product styles.
- Verify the promotional CTA, styled login screen, and dynamic chat fallback with a local Pages-path browser test.

### Repair verification and remaining release work

- Full `npm run test:all` passed: typecheck, 6 unit tests, 7 Firestore Rules emulator tests, 5 root-path Hosting browser tests, and 2 GitHub Pages-path browser tests.
- The Pages-path browser test passed both with no Firebase client config (button correctly remains disabled) and with the registered public client config (button is enabled). Google OAuth itself was not exercised.
- The workflow change and feature code are still on `feature/cadux-messaging-app`; the live site remains unchanged until these updates are merged to `main` and the Pages workflow completes.
- Firebase Authentication's public configuration listed `cadenceaofficial.github.io` as an authorized domain. No Firebase Authentication settings or production Firestore rules were modified.
- Remaining release gaps from the implementation update remain: legal placeholders, unimplemented app-level server-side encryption/KMS, incomplete abuse/lifecycle services, and unverified end-to-end sign-in.

### Live deployment result

- The feature branch was fast-forwarded to `main` at `e4de94f`; GitHub Pages workflow run `47789828031` completed successfully.
- Live Chrome verification confirmed the promotional CTA navigates to `https://cadenceaofficial.github.io/cadux/app/login`, the page renders the Cadux login screen, and the Google sign-in button is enabled.
- A direct visit to a dynamic `/cadux/app/chat/...` URL loaded the Pages fallback and redirected to `/cadux/app/login`. At 375px viewport width the login page had no horizontal overflow, and the browser reported no runtime exceptions.
- This verifies route delivery and client initialization, not completion of a Google OAuth session. Firestore Rules/indexes and Firebase Hosting configuration remain undeployed.
