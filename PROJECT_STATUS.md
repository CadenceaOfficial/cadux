# Project status

**Updated:** 2026-12-07
**Branch:** `feature/cadux-auth-onboarding-fix`
**Release state:** GitHub Pages deployment succeeded after explicit authorization; Firebase Hosting and Firestore Rules remain undeployed.

## In this branch

- Preserved the existing promotional homepage and added public product, shared legal, and support routes.
- Added a separately routed messaging application at `/app` with Google sign-in UI, onboarding, Firestore-backed chat services, profile/settings screens, and light/dark themes.
- Added Firestore rules and emulator tests for adult-date self-declaration, immutable Terms acceptance, profile ownership, conversation membership, preview consistency, message deletion, disappearing messages, and group membership.
- Prepared Firebase Hosting rewrites and response headers for a future shared root-domain host.
- Updated the GitHub Pages workflow to build and publish both experiences under `/cadux/`, including static route entry points and a fallback for dynamic app paths.
- Configured Firebase web client values as repository Actions variables; they are build-time public client settings, not private credentials.
- Fixed the post-Google sign-in loop: route guards now wait for Firebase auth restoration, and Firestore Rules allow an owner to check their deterministic current Terms record before it exists.
- Made account verification failures visible and retryable. Onboarding now requires DOB, adult confirmation and the Terms checkbox, and only enters chat after Firestore confirms the current policy record and eligibility.
- Added Auth Emulator browser coverage for new and returning users, refresh persistence, logout, and chat layout at the eight required viewport widths.

## Required before a real deployment

- Complete an actual Google OAuth sign-in test on the deployed origin; the sign-in UI is enabled and the Pages host is listed in Firebase Auth's public authorized-domain configuration.
- Local `.env.local` is still unconfigured; the registered web app's public client settings are configured as GitHub repository Actions variables for Pages builds.
- Review and deploy Firestore rules/indexes; they are not deployed by this work.
- Confirm the final host/domain and its authorized Google sign-in domain.
- Configure App Check and enforcement, Firestore TTL, and backups.
- Supply approved policy documents and replace the Terms placeholder while keeping version/hash records consistent.
- Complete server-side AES-256-GCM and KMS work before making any application-level encryption claim. Current messages are readable by authorized Firebase service operations.
- Enable and secure Cloud Storage before implementing file uploads; configure trusted deletion processing before offering account deletion.

## Known boundaries

- Age eligibility is an 18+ date-of-birth self-declaration checked by Firestore Rules; it is not independent age assurance.
- Google sign-in and onboarding were exercised end to end against the local Firebase Auth and Firestore emulators. Production Google OAuth, project settings, authorized domain and production Firestore Rules remain unverified or undeployed.
- Pages deployment succeeded. The live homepage CTA routes to `/cadux/app/login`, and a direct dynamic chat URL falls back to the protected login route.
- The current build succeeds, with a bundler size warning for the 603 kB messaging chunk and React Router module directive warnings; see `TESTING.md`.
- See `AUDIT_REPORT.md` for the initial baseline and `SECURITY.md` for current controls and remaining risks.
