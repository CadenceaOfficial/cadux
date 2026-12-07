# Security status and reporting

This document describes the current development branch. It is not an independent security audit or a production readiness statement.

## Current controls

- Marketing routes are public; React route guards keep app views behind Google authentication and onboarding status checks.
- Firestore Rules enforce owner access to private profile/onboarding records, current Terms acceptance, adult date self-declaration, conversation membership, immutable consent, valid message creation, and message deletion rules. Unmatched paths are denied.
- The auth gate can read the current Terms document by the authenticated UID's deterministic document path before it exists; Rules deny reading another UID's acceptance and keep acceptance records append-only.
- Firebase auth restoration and account verification errors are explicit states. Route guards wait for restoration, and onboarding will not route to chat unless the post-write account check is active.
- User-provided IDs, document fields, group member lists, message lengths, expiry values, and profile fields are constrained by Rules and client validation.
- Firestore previews are tied to a message created in the same write. Disappearing messages use a generic preview, and deleting the latest message clears its text preview.
- No service-account credentials or private keys are used by browser code. Firebase web app settings are expected through public `VITE_*` client configuration.
- Firebase Hosting headers include CSP, HSTS, frame/content-type/referrer protections, and a restrictive Permissions Policy. These headers are prepared in `firebase.json` but have not been deployed.
- Playwright and Firestore Rules emulator tests are included; see `TESTING.md`.

## Known limitations and risks

- **High — app-level message encryption is not implemented.** Message bodies are readable Firestore fields. This build does not use end-to-end encryption or claim AES-256-GCM/KMS protection. Authorized Firebase services and project administrators can access stored message text. Complete server-side encryption and key management before relying on application-level encryption requirements.
- **High — production integration is partly unverified.** The registered Firebase web configuration is supplied to the Pages build from repository Actions variables, but Firestore Rules/indexes are not deployed, production-origin Google OAuth has not been completed, and App Check is not enforced. Local emulator OAuth and Firestore onboarding have been exercised.
- **High — current Terms are placeholders.** The onboarding flow can record acceptance of a draft placeholder. Replace the text, bump the version/hash, update the same hash in Rules, and review existing acceptance records before production use.
- **Medium — age is self-declared.** The date is checked against the 18+ threshold by client and Rules, but this is not independent identity or age verification.
- **Medium — abuse controls are incomplete.** No app-specific rate limits, bot challenge, or abuse monitoring is implemented. Firebase Auth/provider protections are not a substitute for application-wide rate limiting.
- **Medium — retention and account deletion are not automated.** Expired messages are unreadable through Rules after their timestamp, but physical cleanup needs Firestore TTL configuration. Account deletion requires a trusted cleanup service and a retention policy.
- **Medium — backup and restore are not configured or tested.** Set up access-controlled backups and an isolated restore test before production data is stored.
- **Medium — GitHub Pages response headers are not configurable here.** The app is published under `/cadux/`, but CSP/HSTS and other Firebase Hosting response headers in `firebase.json` only apply if a future deployment uses Firebase Hosting.
- Cloud Storage is not enabled; uploads are not implemented. Cloud Functions and KMS are not configured.
- Firebase Rules authorize current client operations but do not provide server-side rate limiting, admin audit trails, message encryption, or trusted deletion processing.

## Testing boundaries

Local Rules tests use synthetic data and a demo emulator project. Browser tests check the emulator Google sign-in/onboarding/refresh/logout flow, route guards without Firebase configuration, theme persistence, configured response headers in the Hosting emulator, Pages-path routing, and public/chat responsive sizes. Production-origin Google OAuth, App Check enforcement, Cloud Functions, KMS, storage, backups, and a third-party security assessment remain unverified.

No production data, Firebase deployment, GitHub Pages setting, or external service was changed as part of the implementation work.

## Reporting a vulnerability

Please do not publish details of an exploitable issue before maintainers can investigate. Use the repository's private vulnerability reporting page:

<https://github.com/CadenceaOfficial/cadux/security/advisories/new>

Include the affected route/file, impact, safe reproduction steps, and a suggested mitigation when known. Avoid accessing another person's data, destructive testing, or denial-of-service activity.
