# Project status

## Optional Android background operation (2026-12-16)

- Added an optional Settings guide to open Android app settings and manually choose Unrestricted battery usage. Status is read with `PowerManager.isIgnoringBatteryOptimizations`; no exemption permission is requested and no settings are changed automatically.
- No idle foreground service was added. FCM remains primary for incoming calls. The pre-existing `CaduxActiveCallService` remains limited to active calls with its persistent notification and microphone/camera service types.
- Android/JVM lifecycle tests and device-version checks do not replace physical validation. Process removal, OEM battery behavior, and active-call continuity remain pending across real Android versions. This change is not released.

## Incoming-call delivery reliability follow-up (2026-12-16)

- Working branch: `codex/call-delivery-reliability`, based on the v1.2 Android release branch. This follow-up is local and uncommitted; no Worker deployment, APK release, push, merge, or production change has been made.
- Concrete Android delay source: `CaduxFirebaseMessagingService.onMessageReceived()` synchronously performed authenticated Firestore verification before posting the incoming-call notification. That verification may refresh an auth token and perform one or more network reads with multi-second timeouts, so receipt could precede the visible alert by much of the 45-second ringing window. Notification display now happens first after local expiry, account, duplicate, mute, and active-call checks; Firestore reconciliation runs afterward on a background executor and may dismiss a stale/cancelled call.
- Worker source issues found: incoming-call HTTP v1 payloads were `HIGH` but used a fixed 40-second TTL although ringing lasts 45 seconds; dispatch also repeated an unnecessary delayed read. The old incoming key included the unique callId, so it was not shared between separate calls and is not identified as the cause of cross-call loss. TTL now equals remaining time to the server-timestamped 45-second expiry, incoming pushes omit collapse keys, and the call read is performed once. Worker logs capture each authenticated/credential/Firestore/FCM stage and FCM's message ID.
- Worker retry issue found: an idempotency lock could remain after an unresolved FCM error, and the Worker responded as if dispatch succeeded, so a bounded client retry could be deduplicated instead of repairing delivery. Transient FCM/network errors receive one short server retry; unresolved failures release the lock and return 502 for the existing bounded client retry. Android call-ID dedupe prevents duplicate call screens if an earlier FCM acceptance was acknowledged late.
- Android logs include FCM sent time, original and delivered priority, device wall/elapsed time at receipt, notification post, and full-screen call activity creation. FCM token refresh now logs hashed token-document ID plus Firestore update timing/result without logging raw tokens; invalid FCM tokens continue to be removed by the Worker.
- No production or physical-device before/after latency is available: this source change has not been deployed and no Android handset/emulator is attached. The instrumentation is intended to locate future delays at the caller, Worker, FCM-to-device, and device UI stages. Cross-device wall-clock deltas can be skewed; Android uses `elapsedRealtime` for in-device intervals.
- Verification passed: `npm run test:all` (75 unit tests, 25 Rules tests, deletion integration, two-account Auth Emulator journey, 6 Hosting tests, 6 Pages tests, standard and Pages builds); Cloudflare Worker typecheck plus 5 tests; `npm run test:e2e:calls` (one two-peer voice/video journey); Android `testDebugUnitTest` (19 tests); root typecheck; and `git diff --check`. Emulator and unit tests use synthetic data; they do not measure FCM delivery on production devices.

## Android incoming-call reliability and permission prompt (2026-12-16)

- Active branch: `codex/android-locked-call-v1.2`; implementation commit: `111c6f7` (`Fix Android incoming call lock-screen flow`), pushed with tag `v1.2`.
- Root causes found: notification actions encoded call IDs in `cadux://` Intent data, which the Capacitor WebView could treat as a navigation URL; the Android sync script then deleted the packaged `index.html`; and `MainActivity.onCreate()` did not process the original notification Intent on a killed-process cold start.
- Accept/Decline now use native explicit PendingIntents and safe extras. Locked Accept keeps Keyguard active and exposes a masked call-only surface; Message still requires device authentication. MainActivity handles both cold-start and `onNewIntent()` actions after WebView setup.
- The Android bundle now retains the production app assets and contains a local Cadux recovery page. Android 14+ checks full-screen-intent permission and offers the official settings page once per app version, with a Settings retry path; notification permission is checked separately.
- GitHub Actions release workflow [`49826045108`](https://github.com/CadenceaOfficial/cadux/actions/runs/49826045108) succeeded. [Cadux v1.2](https://github.com/CadenceaOfficial/cadux/releases/tag/v1.2) is Latest and includes `Cadux-v1.2.apk`; downloaded artifact manifest and signature were independently verified against the existing release certificate.
- `npm run test:all`, Cloudflare Worker typecheck/tests, call-flow emulator tests, Android sync, 19 Android JVM tests, and release-variant assembly passed. A handset/emulator was not attached, so lock-screen Accept/Decline, Android permission UI, and device-specific Keyguard/cold-start behavior have not been physically verified. See `TESTING.md` for exact results.

**Updated:** 2026-12-16
**Working branch:** `codex/android-locked-call-v1.2`
**Implementation commit:** `797bfa3` (`Add Cadux usernames and account controls`), merged as `31aa926`; username-availability regression test merged as `5d2d7d0`.
**Release scope:** The public site and web application are published through GitHub Pages. Firestore Rules are deployed to `cadux-22a5d`; Cloud Functions remain source-only.
**Latest UI/messaging release:** `fc9f378` (`Polish Cadux messaging interactions`); GitHub Pages workflow [`49104018385`](https://github.com/CadenceaOfficial/cadux/actions/runs/49104018385) succeeded.
**Latest Android release:** [`v1.2`](https://github.com/CadenceaOfficial/cadux/releases/tag/v1.2), signed APK `Cadux-v1.2.apk`, versionCode 13.

## Local brand and responsive polish (2026-12-13)

- Active work is on `codex/cadux-brand-mobile-polish`; no commit, push, merge, Firebase deployment, or Pages deployment has been made for this change.
- `css/design-tokens.css` is the shared source for the official black, brown, rust, and coral palette and the dark/light semantic surfaces. The static site and React app both consume it through `css/style.css`.
- The supplied transparent PNG is retained unchanged as `assets/cadux-logo-source.png`. The visible-pixel crop in `assets/cadux-logo.png` and generated browser/PWA assets use the exact supplied pixels without stretching; a warm light tile keeps the dark wordmark legible on dark surfaces.
- The New Conversation plus is right-aligned with a CSS tooltip; its expanded panel has an accessible animated close control and retains draft fields. The message list follows initial/latest sent messages and only follows incoming updates while near its bottom.
- Mobile composer spacing uses safe-area padding without the obsolete 64px avatar offset. The collapsed-sidebar control uses the dedicated drawer glyph. Landscape and narrow composer checks were added.
- Automated verification: pending final requested test runs.

## Current integrated change set (2026-12-13)

- Fixed first-time direct-message creation by allowing an eligible caller to read an absent deterministic conversation document while keeping existing reads membership-gated. The client resolves normalized usernames, checks active profiles and caller onboarding, rejects self-chat, and atomically reuses or creates the sorted-UID hash conversation ID.
- Added Firestore Rules coverage for absent-path probing, the two-account DM flow, outsider denial, pending-deletion target denial, and expiry-query denial. Added Auth Emulator coverage that verifies both participants see and send actual message bubbles and that no duplicate conversation is created on repeat entry.
- Removed the app rail completely at widths through 1024px, with browser assertions for zero rail width/no workspace offset and accessible account-menu controls. Desktop rail geometry remains 64px.
- Account switching now invokes Google sign-in from the original click before any sign-out can invalidate the browser's popup gesture. The old chat subtree is cleared during the switch, and cancelling the popup restores the existing profile.
- Promotional homepage app links now use the configured Vite base path for the mobile menu, header, hero, and Download web entry; click-through checks cover root hosting and the `/cadux/` Pages path.
- A trusted expiry-aware message reader is still required for expiring-message history. Rules remain fail-closed; expiry mode reports unavailable and blocks sends. See `ARCHITECTURE.md` and `SECURITY.md`.
- `npm run test:all` passed after the final change set: typecheck, 19 unit tests, 17 Rules tests, deletion emulator integration, one two-account Auth Emulator journey, 5 Hosting tests, 5 Pages tests, and standard plus `/cadux/` production builds. Responsive checks include mobile, tablet portrait/landscape, laptop, and desktop. `npm audit --audit-level=moderate` found 0 vulnerabilities.

## Direct-message loading follow-up (2026-12-13)

- Read-only inspection of `cadux-22a5d` with `firebase firestore:indexes` returned no deployed composite indexes. The live Pages site was last modified by the successful workflow for the current `main` commit (`6d73eb8`); the workflow validates the Firebase project ID as `cadux-22a5d` before building.
- Before the current local UI/messaging enhancement, a read-only Firebase Rules API check confirmed the production Rules source matched the then-current repository file, including the 50-document list bound and member-only conversation listing. The new member-state matches are local and are not part of that production release.
- Root cause: conversation subscription combined `memberIds array-contains` with `updatedAt orderBy`; message subscription combined `neverExpires == true` with `createdAt orderBy`. Both require composite indexes absent from the live project, so the conversation listener failed and the route had no selected conversation to render.
- Both subscriptions now use only single-field filters and retain their existing Rules-compatible limits. Snapshots are sorted client-side by timestamps. No Firestore Rules change or Firebase deployment was made. UI errors now distinguish failed-precondition/index errors, and development logs retain the Firebase error code/details.
- The existing 50-conversation and 100-message bounds remain. Above either bound, a single-field query's subset is not guaranteed to be the newest because Firestore orders by document ID when no timestamp order is requested; use deployed composite indexes or a trusted paginated reader before increasing those limits.
- Auth Emulator coverage asserts the deterministic conversation entry, active selection, participant header, composer/send button, and persisted message after refreshing the direct route. It verifies both users can exchange messages and repeated starts reuse one conversation.
- `npm run test:all` passed: typecheck; 19 unit tests; 16 Rules tests; account-deletion Functions Emulator integration; the two-account Auth Emulator journey; 5 Hosting tests; 5 Pages tests; standard build and `/cadux/` Pages build. The standalone `npm run build` and `npm run build:pages` also passed. No production data, rules, indexes, Pages settings, or Git refs were changed.

## Release result

- GitHub Pages workflow run [`47827256864`](https://github.com/CadenceaOfficial/cadux/actions/runs/47827256864) completed successfully for merge commit `31aa926`.
- Live smoke check passed: the promotional Open Web App link reached `/cadux/app/login`; a directly opened deep app URL fell back to the login route; the Google sign-in control rendered; and the browser reported no runtime errors.
- The initial Pages release contained the web client only; Firestore Rules and account-deletion Functions were not deployed at that point.
- Follow-up fix: Firebase Firestore Rules were deployed to `cadux-22a5d`; the active ruleset now contains an exact username `get` permission for signed-in, non-deleted accounts. Username collection listing remains denied.
- Pages workflow run [`47832814133`](https://github.com/CadenceaOfficial/cadux/actions/runs/47832814133) completed successfully for merge commit `5d2d7d0`.

## Implemented in this update

- Added normalized, case-insensitive 3–20 character usernames with reserved-name protections, live availability states, selectable suggestions, atomic Firestore reservation, username-based direct/group chat creation, and safe transaction-based username changes.
- Extended onboarding with username selection and added a username-only migration route for eligible accounts that predate usernames.
- Persisted emoji profile avatars in Firestore and reused them in profile, account controls, conversations, headers, and message history.
- Replaced the chat sidebar's UID label with the saved username, added a collapsible desktop conversation list, removed duplicate chat-list branding, and removed internal service-configuration statuses from Settings.
- Moved profile/settings access into the account menu at mobile/tablet breakpoints; the permanent left rail is hidden at widths up to 1024px. Desktop navigation remains in the left rail.
- Added account switching, Help, and sign-out to the avatar menu. Theme state resets between accounts and loads the signed-in user's Firestore preference.
- Replaced the Cadux logo references with the user-supplied JPEG, preserving its ratio with contained image rendering.
- Prepared trusted account deletion in `functions/`: blocks an account, anonymizes historical sender UIDs, preserves other participants' history and groups, removes the deleted user from active membership, deletes user data and the username reservation, and uses a retried trigger to complete Auth removal. Pending jobs can be reauthenticated and resumed.
- Updated Firestore rules, tests, Firebase emulator configuration, and project documentation.

## UI/messaging enhancement (2026-12-13)

- Added Firestore-backed member read markers, per-conversation private nicknames, and append-only personal hidden-message records, with ownership and membership rules plus emulator coverage.
- Updated the chat UI with per-user unread indicators, grouped messages, a plus-only New Conversation control, anchored copy/delete actions for right-click and touch hold, a full-viewport conversation-details dialog with nickname editors, the exact `Message...` composer placeholder, softer transitions, and reduced-motion handling.
- Individual DM routes omit the global app topbar; the dashboard keeps it. The details overlay locks background scrolling and returns focus to its trigger. Browser feature checks cover two separate emulator accounts and representative mobile/desktop widths.
- The requested replacement JPEG is already present at `assets/cadux-logo.jpg` and is used by the shared app branding; no unrelated image was substituted.
- The member-state Rules were deployed to `cadux-22a5d` after all emulator tests passed. This Rules-only deployment did not change production data, indexes, Pages settings, Functions, Storage, or KMS. The Pages build and deploy completed for `fc9f378`; live homepage and direct chat route checks returned HTTP 200.
- The Auth Emulator journey exposed a stale selected-conversation render during account switching. A membership guard now prevents read-state writes for the previous account's conversation; the complete journey passes with no browser runtime errors.
- Firebase Storage, KMS, and other paid/deferred services remain unused. Global message deletion continues to depend on the existing Firestore Rules-authorized sender transaction.

## Backend and deployment readiness

- The shared Firebase project is `cadux-22a5d`. Browser Firebase values are public client configuration; the local `.env.local` values are not configured in this checkout.
- `firestore.rules` was deployed to `cadux-22a5d` in the username availability fix. The active production rulesets were checked through the Firebase Rules API; an authenticated production account was not used to run a live username check.
- The callable and Firestore deletion trigger are local source only. Production account deletion is disabled unless `VITE_ACCOUNT_DELETION_ENABLED=true` is set in a build targeting a verified Functions deployment. Do not enable it before deployment and verification.
- Cloud Storage, KMS-based message encryption, and App Check enforcement are not configured. File uploads remain disabled. Message bodies remain readable by authorized Firestore access; no encryption claim is made.
- The backend-only `account_deletion_jobs/{uid}` record retains the UID for retry and access blocking. Its retention period and backup behavior still need owner review.
- Terms/legal text remains placeholder content. Replace text and policy hash/version together before accepting production consent.

## Verification

After the username availability fix, `npm run test:all` passed five consecutive complete runs. Every run passed TypeScript checking; 17 unit tests; 13 Firestore Rules emulator tests; two-account Functions deletion integration; one Auth Emulator browser journey; five Hosting browser tests; two GitHub Pages path tests; and both standard and `/cadux/` production builds. The added Rules test checks that a signed-in pre-onboarding account can read exact available/taken username documents while collection listing remains denied.

The Auth Emulator account-chooser helper flaked once during an earlier batch. It now targets the visible “Add new account” control and retries only while the chooser remains visible. The focused auth E2E passed after the adjustment, then five fresh full-suite runs passed. Both root and Functions dependency audits report 0 vulnerabilities. The build emits non-failing warnings for the ~630 kB messaging bundle, React Router module directives, and the existing non-module marketing scripts.

## Remaining owner actions

1. Supply local Firebase web app values in ignored `.env.local` for local emulator/production testing.
2. Verify authenticated username onboarding against a real test account. Review and deploy any required Firestore indexes if production queries report missing-index errors; this fix deployed Rules only.
3. Review the deletion and data-retention policy, deploy the callable and trigger, then enable the deletion feature only in builds targeting that deployed backend.
4. Configure App Check and enforcement, Firestore TTL, and backups/restore.
5. Replace placeholder Terms/legal documents and keep version/hash values consistent.
6. Complete production-origin Google OAuth and authorized-domain checks.
7. Do not enable Cloud Storage or KMS until separately configured and reviewed.
