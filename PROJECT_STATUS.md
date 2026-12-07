# Project status

**Updated:** 2026-12-07
**Branch:** `feature/cadux-messaging-app`
**Release state:** Development branch; commit and push are authorized. No merge or deployment has been made.

## In this branch

- Preserved the existing promotional homepage and added public product, shared legal, and support routes.
- Added a separately routed messaging application at `/app` with Google sign-in UI, onboarding, Firestore-backed chat services, profile/settings screens, and light/dark themes.
- Added Firestore rules and emulator tests for adult-date self-declaration, immutable Terms acceptance, profile ownership, conversation membership, preview consistency, message deletion, disappearing messages, and group membership.
- Prepared Firebase Hosting rewrites and response headers without changing GitHub Pages settings or workflows.
- Verified all public, legal, support, and protected app route rewrites in the Hosting emulator; five Playwright tests cover those routes, mobile header navigation, configured response headers, themes, and representative viewport sizes.

## Required before a real deployment

- Provide Firebase web app client configuration in local environment variables; values were not available in this checkout.
- Review and deploy Firestore rules/indexes; they are not deployed by this work.
- Confirm the final host/domain and its authorized Google sign-in domain.
- Configure App Check and enforcement, Firestore TTL, and backups.
- Supply approved policy documents and replace the Terms placeholder while keeping version/hash records consistent.
- Complete server-side AES-256-GCM and KMS work before making any application-level encryption claim. Current messages are readable by authorized Firebase service operations.
- Enable and secure Cloud Storage before implementing file uploads; configure trusted deletion processing before offering account deletion.

## Known boundaries

- Age eligibility is an 18+ date-of-birth self-declaration checked by Firestore Rules; it is not independent age assurance.
- Google sign-in was not exercised against the real Firebase project because the client configuration and authorized production domain were unavailable.
- The existing GitHub Pages workflow publishes only the promotional static files and is unchanged. It will not publish the app routes.
- The current build succeeds, with a bundler size warning for the 603 kB messaging chunk and React Router module directive warnings; see `TESTING.md`.
- See `AUDIT_REPORT.md` for the initial baseline and `SECURITY.md` for current controls and remaining risks.
