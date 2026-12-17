# Testing and verification

## Commands

```sh
npm run typecheck
npm test
npm run test:rules
npm run test:e2e:auth
npm run test:e2e:calls
npm run test:e2e
npm run build
npm run build:pages
npm run test:e2e:hosting
npm run test:e2e:pages
npm run android:sync
npm run android:apk:debug
(cd android && ./gradlew testDebugUnitTest)
npm run test:all
npm --prefix cloudflare-worker run typecheck
npm --prefix cloudflare-worker test
npm run android:sync
cd android && ./gradlew testDebugUnitTest assembleRelease --no-daemon
npm audit --audit-level=moderate
```

`npm run test:all` runs type checking, unit tests, Firestore Rules emulator tests, Auth Emulator sign-in/onboarding checks, Firebase Hosting route/header browser checks, and GitHub Pages `/cadux/` artifact checks.

`npm run android:sync` builds the dedicated Android app shell, synchronizes it into Capacitor's local asset directory, and verifies that `index.html`, all local HTML/CSS asset references, and the packaged Capacitor config are valid. It also guards against using the promotional homepage or a development server URL as the Android entry. The 20-launch cold/warm lifecycle and notification-entry smoke run requires a connected Android device or configured emulator.

## Coverage

- Unit: UTC date parsing/adult threshold, exact Terms SHA-256, system theme selection, saved theme restoration.
- Android JVM unit: incoming-call handoff/claim policy, ringtone policy, notification IDs, avatar URL validation, and full-screen-intent permission prompt version/grant/call suppression policy.
- Unit: UTC date parsing/adult threshold, exact Terms SHA-256, system theme selection/restoration, username normalization/reserved names/suggestions, login/onboarding/legacy username routing, and pending-deletion recovery state.
- Firestore Rules emulator: atomic onboarding/username reservation, case-insensitive collision, reserved-identity rejection, username transaction changes, under-18 rejection, immutable consent, profile/avatar ownership, conversation and message access, message update/delete boundaries, preview spoofing, expiry-query denial (kept fail-closed), group member profiles, deleted-user blocking, preserved anonymized history for peers, and member-state ownership for read markers, nicknames, and hidden messages.
- Auth Emulator Playwright: two independent Google-provider accounts, onboarding and case-insensitive username resolution, self/nonexistent username errors, deterministic one-to-one creation, both participants sending and receiving messages, repeat access without duplicate conversations, refresh persistence, per-user unread/read state, nickname privacy and persistence, message grouping, clipboard, personal hiding persistence, sender-only global deletion, right-click/long-press actions, full-screen details at phone size, light/dark switching, logout/account switching, and account-menu access to Profile/Settings/Help/Switch/Sign out. Regression checks cover the right-aligned plus/tooltip, close-and-reopen draft retention, post-send bottom scrolling, mobile composer bounds, and the drawer icon. Responsive checks cover 320px through 1920px plus 667×375 landscape and preserve the desktop rail.
- Functions Emulator integration: creates two synthetic accounts and direct/group conversations, seeds an interrupted deletion job, checks authenticated status recovery, resumes deletion, verifies Firebase Auth removal, profile/private/settings/policy/username removal, sender UID anonymization, peer history retention, active-membership removal, single system notices, and job completion.
- Firebase Hosting Playwright: public/legal/support route rendering, `/app` auth guard when config is absent, reachable mobile public navigation with both app entry links, shared brand token values in both themes, supplied logo rendering, theme persistence, configured headers, and marketing/public/login fit at 320×568, 375×812, 430×932, 768×1024, 1024×1366, 1366×768, 1440×900, and 1920×1080.
- Hosting emulator: route rewrites and configured CSP, HSTS, frame, content-type, and referrer headers are exercised against the built artifact; it does not contact production Firebase.
- GitHub Pages Playwright: builds at `/cadux/` and checks Open Web App, Sign In, the Download web entry, mobile-menu navigation, dynamic app route fallback through `404.html`, and successful favicon, Apple touch, and PWA icon asset requests. Production-origin OAuth remains untested; emulator Google OAuth is covered by the Auth Emulator browser test.

### Account-scoped chats, notes, and calls

- Unit and Rules Emulator coverage exercises per-account chat lock/delete state, note ownership and 16-hour expiration, call-history hiding/clearing, and note tap-to-edit.
- The Calls Emulator Playwright journey verifies individual call-log deletion and clearing one account's history without deleting shared call records.
- The Auth Emulator journey uses Auth, Firestore, and Functions emulators; the account-status check calls `getCaduxAccountDeletionStatus`, so omitting Functions causes a misleading sign-in timeout before onboarding.
- Note Rules allow authenticated accounts to read active notes, deny owner and peer reads after expiry, and retain eligible-owner-only writes. Connection records are synced only while a note is active, avoiding listeners against missing peer-note documents. Rules coverage verifies cross-account reads, exact 16-hour lifetime, expiry denial, republishing after expiry, and edit-time lifetime preservation.
- Chat locks store only a per-chat PBKDF2-SHA-256 verifier and random salt in the owner's private member state. The browser test covers password setup, incorrect password handling, opening again after navigation, background relocking, and password-authenticated lock removal. Failed-attempt throttling is local to the account/device and is not server-enforced.
- Web Auth Emulator checks assert exact sent/incoming bubble colors in light and dark themes, including hover, focus, and active states. The two-account browser journey also checks locked-chat password prompts, failed-password rejection, background relocking, hidden previews, and suppressed notification content.
- A previously server-confirmed member-state snapshot remains usable from Firestore's cache while offline; unit coverage and the message-delivery browser journey verify that route changes do not hide the persisted retryable outbox.

### Message preview/chat consistency (2026-12-16)

- Root cause: the production message listener queried permanent messages with `neverExpires == true` and `orderBy(createdAt desc)`, which requires a composite index absent from production. The read-only index listing showed the available READY message index includes `neverExpires`, `expiresAt`, and `createdAt`. The conversation preview and message are committed atomically, so the sidebar could show a confirmed preview while the independent chat query failed.
- The permanent-message query now also filters `expiresAt == null`, matching the already-deployed composite index. The chat additionally watches the actual Firestore document named by the conversation's `lastMessageId` and merges that document with query results; it never renders preview text as a message. A conversation member can read a missing message reference as a missing snapshot, allowing the app to surface the inconsistency instead of receiving a Rules evaluation error. Other unreadable latest-document references are surfaced as an inline error, and diagnostics include the conversation/message IDs but not message text.
- Regression coverage reproduces a conversation preview pointing at a valid message outside the bounded 100-message query, verifies the message appears from its Firestore document, confirms a deleted latest-message reference returns a missing snapshot to members, and exercises bidirectional rapid sends, a 4,000-character message, navigation away immediately after send, sender-offline retry, recipient-offline reconnect, client reloads, and exactly-once persistence.
- Verification after the Rules adjustment: `npm test` passed (14 files / 76 tests), `npm run test:rules` passed (25 tests, including reads of deleted latest-message references), the two-account `npm run test:e2e:messages` passed, and `npm run test:e2e:auth` passed on an isolated rerun. `npm run build`, Android asset verification, `./gradlew testDebugUnitTest assembleRelease`, Worker tests, the calls emulator journey, Hosting tests, and Pages tests passed. The combined `npm run test:all` encountered intermittent Firestore Emulator connectivity failures during its Auth browser journey; no production Firestore deployment was performed.

## Current follow-up verification (2026-12-13)

- Direct-message investigation: read-only `firebase firestore:indexes --project cadux-22a5d --pretty` returned no composite indexes in the production project. The deployed Pages workflow run `49085792759` succeeded for current `main` commit `6d73eb8`, and its workflow validates `VITE_FIREBASE_PROJECT_ID` against `cadux-22a5d`. The conversation and permanent-message listeners previously required composite indexes; both now use a single-field filter with the existing 50/100 limits and timestamp-sort the snapshots locally. Firestore Rules were unchanged.
- Before this UI/messaging enhancement, read-only Firebase Rules API inspection confirmed that the active `cloud.firestore` release matched the repository Rules then in effect and preserved the 50-conversation query limit and membership requirement. After the emulator suite passed, the added member-state Rules were deployed with `firebase deploy --only firestore:rules --project cadux-22a5d`; the CLI confirmed the release completed. No indexes, production data, Functions, Storage, or KMS services were deployed.
- The index-free listener retains the existing 50-conversation/100-message bounds. Above those bounds, the subset is not guaranteed to be newest because the query does not server-order by timestamp; a future limit increase should use deployed composite indexes or a trusted paginated reader.
- Added service tests that assert both chat query shapes have no composite-index order clauses and that conversation snapshots are sorted newest-first. Expanded the Auth Emulator journey to assert the actual sidebar link, selected state, correct participant username, composer and send button after starting and after reloading the direct URL, then verify both accounts can exchange messages.
- Latest `npm run test:all`: passed (typecheck; 6 unit test files / 19 tests; 17 Rules tests; account-deletion Functions Emulator integration; one two-account Auth Emulator browser journey; 5 Hosting tests; 5 Pages tests; standard and `/cadux/` builds). `npm audit --audit-level=moderate` found 0 vulnerabilities. Build warnings remain for the large messaging chunk, React Router module directives, legacy non-module marketing scripts, and the Pages CSS path warning.
- Firestore Rules deployment completed to `cadux-22a5d`. No indexes, production data, GitHub Pages settings, or Functions were changed by that deployment. Pages workflow [`49104018385`](https://github.com/CadenceaOfficial/cadux/actions/runs/49104018385) succeeded for `fc9f378`; live `/cadux/` and `/cadux/app/chat/` returned HTTP 200. Production-authenticated chat remains untested.

- The Auth Emulator browser journey now creates two independent adult accounts, resolves the other user's username case-insensitively, creates/reopens one deterministic DM, and verifies actual message bubbles are sent and read in both directions.
- Responsive checks cover 320, 360, 375, 390, 430, 768, and 1024 pixel widths plus tablet landscape and desktop. At widths through 1024px the rail has `display:none`, a zero-width rect, and no workspace offset; desktop retains the 64px rail. Account menu controls and popup bounds are checked on phones and tablets.
- Account switching now starts Google `signInWithPopup` directly from the click before an existing session can unmount the app. The old chat subtree is cleared during the switch; cancelling the popup restores the current profile. This is covered in the Auth Emulator two-account browser journey.
- Promotional homepage app links use Vite's deployment base path for the mobile menu, header, hero, and Download web entry. Browser tests click these links at both `/` and the GitHub Pages `/cadux/` path.
- The browser test exposed a pending-server-timestamp rendering race. Message rows now use an estimated timestamp while a write is pending and tolerate a missing timestamp.
- Firestore Rules allow the eligible caller to probe an absent deterministic conversation path and still require membership for existing reads. Conversation creation blocks pending-deletion participants. The exact regression and two-account flow are covered by emulator tests.
- Expiring-message collection queries remain denied by Rules, even with a future client timestamp filter. The client skips that query while expiry is off and presents an unavailable state with sending disabled if expiry is enabled. A trusted expiry-aware reader remains required.
- `npm run test:all`: passed after the final account-switch and public-link changes. Results: TypeScript clean; 5 unit test files / 17 tests; 16 Firestore Rules tests; two-account account-deletion emulator integration; 1 authenticated two-account browser journey; 5 Firebase Hosting browser tests; 5 Pages deployment tests; standard production build and `/cadux/` Pages build both passed.
- `npm audit --audit-level=moderate` and `npm --prefix functions audit --audit-level=moderate`: both found 0 vulnerabilities.
- The authenticated journey had no browser runtime errors and asserted actual message bubbles (not just sidebar previews). The responsive rail/menu geometry checks passed at all listed viewports. The Pages build emits an existing `/cadux/css/style.css` build-time path warning and leaves that URL to runtime resolution; the Pages route tests passed.
- Standard builds also emit the existing large messaging chunk and React Router module-directive warnings; existing marketing scripts remain non-module scripts. These warnings did not fail builds.

## Verification record

### Optional Android background operation (2026-12-16)

- `npm run typecheck`: passed.
- `npm run build`: passed; existing non-failing large-chunk, React Router directive, and legacy marketing-script warnings remain.
- `cd android && ./gradlew testDebugUnitTest`: passed after the native plugin changes (19 tests, zero failures or skips).
- `npm test`: passed on the non-concurrent rerun; all 14 files / 75 tests passed. The earlier run had a 10-second timeout in the unrelated Storage & Backup settings test while the production build ran concurrently.
- No physical Android devices were available. Recents swipe-away behavior, battery-optimization setting effects, and OS-version/OEM lifecycle behavior remain unverified. No release was made.

### Incoming-call delivery reliability follow-up (2026-12-16)

- `npm run test:all`: passed. TypeScript; 14 unit-test files / 75 tests; Firestore Rules Emulator / 25 tests; account-deletion Functions Emulator integration; one two-account Auth Emulator browser journey; Hosting browser / 6 tests; Pages browser / 6 tests; standard and `/cadux/` production builds.
- `npm --prefix cloudflare-worker run typecheck && npm --prefix cloudflare-worker test`: passed; Worker TypeScript clean and 1 test file / 5 tests. Coverage asserts high-priority Android payloads, call-expiry TTL, absence of incoming-call collapse keys, transient FCM retry/message ID capture, invalid-token cleanup, idempotency-lock release shape, and rejection of calls without a server creation timestamp.
- `npm run test:e2e:calls`: passed; one synthetic two-peer browser journey covered voice/video calls, rejected/missed calls, permission denial, and Call History. The emulator emitted its existing TURN lookup timeout warning; the test still completed successfully.
- `cd android && ./gradlew testDebugUnitTest --no-daemon --console=plain`: passed; 19 Android JVM tests, zero failures or skips. This verifies compilation/unit-level policies, not FCM behavior on a device.
- Final `npm run typecheck` and `git diff --check`: passed.
- No Android device or emulator was attached (`adb devices -l` returned no devices). Locked/idle phone delivery, Wi-Fi/mobile-data transitions, app swiped from Recents, notification priority downgrade behavior, and actual full-screen launch were not physically tested.
- No production delivery traces or before/after latency measurements are available. The new structured logs have not been deployed; Worker mock timings are not representative of live FCM or Firestore latency. After authorized rollout, correlate caller/Worker logs by `callId`, compare FCM `sentTime` to Android receipt, and use Android `elapsedRealtime` from receipt through notification and activity display.
- No Worker deployment, Firebase deployment, APK release, commit, push, or merge was performed. Production verification remains required before publishing. Existing non-failing build warnings remain for oversized bundles, React Router module directives, non-module marketing scripts, and `/cadux/css/style.css` runtime resolution.

### Android incoming-call v1.2 verification (2026-12-16)

- `npm run test:all`: passed. TypeScript check; 14 unit-test files / 75 tests; Firestore Rules Emulator / 25 tests; two-account Functions Emulator deletion integration; two-account Auth Emulator browser journey; Firebase Hosting browser / 6 tests; GitHub Pages `/cadux/` browser / 6 tests; standard production build and Pages build.
- `npm --prefix cloudflare-worker run typecheck && npm --prefix cloudflare-worker test`: passed; TypeScript clean and 1 test file / 2 tests.
- `npm run test:e2e:calls`: passed; synthetic authenticated peers completed WebRTC voice/video, reject/missed-call, permission-denial, and call-history checks. Emulator warned that TURN lookup timed out because no TURN broker is configured; the peer-call test still passed.
- `npm run android:sync`: passed and copied `index.html` plus `call-recovery.html` into the native bundle. `./gradlew testDebugUnitTest assembleRelease --no-daemon --console=plain`: passed; 19 Android JVM tests passed and the v1.2 release variant assembled. The local APK is unsigned; the release workflow signs with and checks the existing certificate.
- APK manifest inspection confirmed application ID `com.cadenceaofficial.cadux`, version code `13`, version name `v1.2`; packaged assets contain the app entry and recovery page.
- No Android handset or emulator was attached. Lock-screen Accept/Decline, notification permission UI, Android process-kill recovery, and device-specific Keyguard behavior were not physically verified. Automated browser/Functions tests and JVM tests do not substitute for those checks.
- GitHub Actions release run [`49826045108`](https://github.com/CadenceaOfficial/cadux/actions/runs/49826045108) passed signing and certificate validation. GitHub Release [`v1.2`](https://github.com/CadenceaOfficial/cadux/releases/tag/v1.2) is Latest and contains `Cadux-v1.2.apk`. The downloaded APK was verified locally: application ID `com.cadenceaofficial.cadux`, version code 13, version name v1.2, and signature matching the pinned existing certificate.
- The release workflow reported non-failing maintenance warnings that `actions/setup-java@v4` is deprecated and `actions/setup-java@v4` / `actions/upload-artifact@v4` use Node 20 (GitHub currently forces Node 24). The release completed successfully; action upgrades remain maintenance work.

### Username availability production fix (2026-12-07)

- Root cause: the active `cadux-22a5d` Firestore Rules release did not contain a `/usernames/{username}` match. The browser's exact `getDoc` request was denied by default, and the onboarding UI displayed its generic connection message.
- Added a Firestore Rules emulator regression test for a signed-in user with no profile yet: checking both an available and a taken username succeeds, while listing `/usernames` is denied.
- `npm run test:rules && npm run typecheck`: passed (13 Firestore Rules tests; TypeScript clean).
- `npm run test:all`: passed in five consecutive runs after the test change. Each run passed typecheck; 17 unit tests; 13 Firestore Rules tests; the two-account deletion emulator test; one Auth Emulator browser journey; 5 Hosting tests; 2 Pages-path tests; and both production builds.
- `firebase deploy --only firestore:rules --project cadux-22a5d`: succeeded. The active Firestore Rules API release was read back and verified to contain the exact username lookup rule.
- The deployed client still denies username collection listing and no email field is returned. No Firebase Functions or other Firebase services were deployed. A production Google account was not used for a live username query; the exact operation was verified with the Rules Emulator.
- Pages workflow run [`47832814133`](https://github.com/CadenceaOfficial/cadux/actions/runs/47832814133) completed successfully after the rules-test merge.

### Final username/account-controls verification (2026-12-07)

- `npm run test:all`: passed in five consecutive complete runs after the final implementation and test-helper adjustment.
- Each run passed TypeScript type checking, 5 unit test files / 17 tests, Firestore Rules emulator / 12 tests, the two-account Functions deletion emulator integration, Auth Emulator / 1 browser journey, Hosting emulator / 5 browser tests, and GitHub Pages path / 2 browser tests.
- The authenticated browser journey covered login, username onboarding, refresh persistence, chat access, sidebar collapse, account menu/help/switch/sign-out, and layout at 320×568, 375×812, 430×932, 768×1024, 1024×1366, 1366×768, 1440×900, and 1920×1080.
- Each complete run included a normal production build and a `/cadux/` Pages build. Both completed. Build warnings remain for the large messaging chunk (about 630 kB minified), React Router module-level `use client` notices, and legacy marketing scripts intentionally kept as non-module scripts.
- The Auth Emulator chooser setup initially flaked in one of the first five-run attempts. The helper now targets the visible “Add new account” button and retries only while the chooser remains visible. A focused `npm run test:e2e:auth` passed after that adjustment, followed by the five successful complete runs above.
- `npm audit --audit-level=moderate`: 0 vulnerabilities. `npm --prefix functions audit --audit-level=moderate`: 0 vulnerabilities.
- `npm --prefix functions run build`: passed as part of each account-deletion integration run.
- Emulator tests use synthetic accounts and `demo-cadux-22a5d`; they do not contact production Firebase.
- `git diff --check`: passed after documentation updates.

### Prior verified run (2026-12-07)

- `npm run test:all`: passed (typecheck; 4 unit test files / 10 tests; Firestore Rules emulator / 8 tests; Auth Emulator / 1 browser test; Hosting emulator / 5 browser tests; Pages path / 2 browser tests).
- Production build: passed. Rolldown reports the lazily loaded messaging bundle at about 603 kB minified, and reports module-directive warnings in React Router. Static marketing scripts are intentionally retained as non-module files.
- `npm audit --audit-level=moderate`: 0 vulnerabilities.
- `git diff --check`: passed.
- Live GitHub Pages Chrome check: homepage CTA navigated to `/cadux/app/login`, Google button was enabled, 375px page had no horizontal overflow, and direct dynamic chat route returned to login with no runtime errors. OAuth was not clicked.
- GitHub Actions Pages workflow completed successfully after `e4de94f` was pushed to `main`.

## Not covered by local tests

- Production Google OAuth, authenticated production username queries, Firebase project settings beyond deployed Rules, App Check enforcement, Cloud Storage, Cloud Functions, KMS, backup/restore, and production domain behavior remain unverified or require setup.
- No destructive, load, or production-user data testing was performed. The Firestore Rules deployment is recorded above.
- Emulator test data is synthetic and uses `demo-cadux-22a5d`.
