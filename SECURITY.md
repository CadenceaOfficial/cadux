# Security status and reporting

This document describes the current development branch. It is not an independent security audit or a production readiness statement.

## Current controls

- Marketing routes are public; React route guards keep app views behind Google authentication and onboarding status checks.
- Firestore Rules enforce owner access to private profile/onboarding records, current Terms acceptance, adult date self-declaration, conversation membership, immutable consent, valid message creation, and message deletion rules. Unmatched paths are denied.
- Direct messaging resolves a normalized username reservation to a UID without exposing email, checks the active profile, then uses a deterministic UID-pair document ID and a transaction for create-if-absent behavior. Rules allow an eligible user to probe only an empty deterministic conversation path; reads of existing conversations still require membership. Creation validates both active profiles and blocks either participant when an account-deletion job exists. A profile is created only by validated onboarding and its status is client-immutable.
- Case-insensitive usernames use normalized reservation document IDs. Rules deny listing, updates, cross-user reservation changes, reserved prefixes, and reads by accounts with a deletion job. Username changes commit the profile update and reservation swap atomically.
- Public profile documents contain only display name, username, avatar, and account status; they are exact-read only, not listable. Private email is never copied into a user search result.
- The prepared trusted deletion workflow blocks a pending account through Rules, anonymizes historical sender UIDs before removing conversation membership, retains messages and a generic deletion notice for peers, then removes the user's profile/private/settings/policy records and username. A retried Firestore trigger independently completes Firebase Auth deletion.
- The auth gate can read the current Terms document by the authenticated UID's deterministic document path before it exists; Rules deny reading another UID's acceptance and keep acceptance records append-only.
- Firebase auth restoration and account verification errors are explicit states. Route guards wait for restoration, and onboarding will not route to chat unless the post-write account check is active.
- User-provided IDs, document fields, group member lists, message lengths, expiry values, and profile fields are constrained by Rules and client validation.
- Firestore previews are tied to a message created in the same write. Disappearing messages use a generic preview, and deleting the latest message replaces its preview with the generic text `Message deleted`.
- Private `memberState/{auth.uid}` documents require current membership. Nicknames are scoped to that caller and other members of the same conversation; hidden-message records are append-only and read state can reference only a message in that conversation (or its latest generic deleted-message preview).
- Delete from me writes an owner-only hidden-message record. Delete for everyone uses the existing transaction and Rules permit deletion only when the authenticated sender owns the message and the conversation preview remains consistent.
- No service-account credentials or private keys are used by browser code. Firebase web app settings are expected through public `VITE_*` client configuration.
- Firebase Hosting headers include CSP, HSTS, frame/content-type/referrer protections, and a restrictive Permissions Policy. These headers are prepared in `firebase.json` but have not been deployed.
- Playwright and Firestore Rules emulator tests are included; see `TESTING.md`.

## Known limitations and risks

- **High — app-level message encryption is not implemented.** Message bodies are readable Firestore fields. This build does not use end-to-end encryption or claim AES-256-GCM/KMS protection. Authorized Firebase services and project administrators can access stored message text. Complete server-side encryption and key management before relying on application-level encryption requirements.
- **High — production integration is partly unverified.** Firestore Rules are deployed to `cadux-22a5d`, and the active Rules API release was verified to contain the username lookup grant. A read-only index listing on 2026-12-13 returned no composite indexes. The chat queries were changed to use the existing single-field indexes, with Rules unchanged. The app has not been exercised with an authenticated production test account; production-origin Google OAuth and App Check enforcement remain unverified.
- **High — production chat integration remains partly unverified.** The `/conversations/{id}/memberState/{uid}` Rules for read markers, per-user nicknames, and personal message hiding were deployed to `cadux-22a5d` after Rules Emulator tests passed. Production-authenticated behavior has not yet been tested; no production data was modified.
- **High — current Terms are placeholders.** The onboarding flow can record acceptance of a draft placeholder. Replace the text, bump the version/hash, update the same hash in Rules, and review existing acceptance records before production use.
- **High — disappearing-message listing is not operational.** Rules correctly deny an expiring-message collection query because a client-provided expiry cutoff cannot prove the server `request.time` condition. The client only loads non-expiring messages; expiry mode is visibly unavailable and sending is blocked. Implement and deploy a trusted, membership-checked expiry-aware message reader before enabling disappearing messages. Do not loosen message read Rules to make the client query pass.
- **Medium — age is self-declared.** The date is checked against the 18+ threshold by client and Rules, but this is not independent identity or age verification.
- **Medium — abuse controls are incomplete.** No app-specific rate limits, bot challenge, or abuse monitoring is implemented. Firebase Auth/provider protections are not a substitute for application-wide rate limiting.
- **High — trusted account deletion is not deployed.** Functions source provides a callable, a retry trigger, and a pending-job recovery check, but the production app keeps deletion disabled until these are deployed and verified. The backend-only job retains the deleted Firebase UID in its path to support resume/blocking; its retention period needs review. Historical messages remain for peers with sender IDs replaced by a generic sentinel. Firebase backup retention is not covered by this workflow.
- **Medium — retention is partly manual.** Expired messages are unreadable through Rules after their timestamp, but physical cleanup needs Firestore TTL configuration. No retention period for deletion-job metadata or backups is configured.
- **Medium — backup and restore are not configured or tested.** Set up access-controlled backups and an isolated restore test before production data is stored.
- **Medium — GitHub Pages response headers are not configurable here.** The app is published under `/cadux/`, but CSP/HSTS and other Firebase Hosting response headers in `firebase.json` only apply if a future deployment uses Firebase Hosting.
- Cloud Storage is not enabled; uploads are not implemented. Cloud Functions source is prepared locally but not deployed; KMS is not configured.
- Firebase Rules authorize current client operations but do not provide server-side rate limiting, admin audit trails, message encryption, or trusted deletion processing.

## Testing boundaries

Local Rules tests use synthetic data and a demo emulator project. Browser tests check emulator Google sign-in/onboarding/refresh/logout, username selection, legacy username setup, pending-deletion blocking, account popup navigation, route guards, theme persistence, configured response headers, Pages-path routing, and responsive layouts. The two-account messaging journey also checks private nickname and hidden-message isolation, read/unread persistence, grouping, copy, sender-only global deletion, touch actions, and full-screen details. A Functions emulator test uses two synthetic accounts to verify deletion recovery, Auth removal, sender anonymization, conversation preservation, membership removal, and system notices. Production-origin Google OAuth, an authenticated production username lookup, App Check enforcement, Functions deployment/retry delivery, KMS, storage, backups, and a third-party security assessment remain unverified.

No production user data was changed. The authorized follow-up deployed Firestore Rules only; no Functions, Cloud Storage, KMS, or App Check configuration was deployed. GitHub Pages settings were not changed.

## Reporting a vulnerability

Please do not publish details of an exploitable issue before maintainers can investigate. Use the repository's private vulnerability reporting page:

<https://github.com/CadenceaOfficial/cadux/security/advisories/new>

Include the affected route/file, impact, safe reproduction steps, and a suggested mitigation when known. Avoid accessing another person's data, destructive testing, or denial-of-service activity.
