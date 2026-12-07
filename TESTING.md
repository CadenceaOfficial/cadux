# Testing and verification

## Commands

```sh
npm run typecheck
npm test
npm run test:rules
npm run test:e2e:auth
npm run test:e2e
npm run build
npm run test:e2e:hosting
npm run test:e2e:pages
npm audit --audit-level=moderate
```

`npm run test:all` runs type checking, unit tests, Firestore Rules emulator tests, Auth Emulator sign-in/onboarding checks, Firebase Hosting route/header browser checks, and GitHub Pages `/cadux/` artifact checks.

## Coverage

- Unit: UTC date parsing/adult threshold, exact Terms SHA-256, system theme selection, saved theme restoration.
- Unit: UTC date parsing/adult threshold, exact Terms SHA-256, system theme selection/restoration, username normalization/reserved names/suggestions, login/onboarding/legacy username routing, and pending-deletion recovery state.
- Firestore Rules emulator: atomic onboarding/username reservation, case-insensitive collision, reserved-identity rejection, username transaction changes, under-18 rejection, immutable consent, profile/avatar ownership, conversation and message access, message update/delete boundaries, preview spoofing, disappearing-message preview redaction, group member profiles, deleted-user blocking, and preserved anonymized history for peers.
- Auth Emulator Playwright: new Google-provider account, DOB and separate age/Terms consent requirements, username availability, onboarding write/read-back, protected chat access, reload persistence, logout, account switching, Help navigation, tablet/mobile account-menu Profile/Settings links, sidebar collapse, no permanent app rail at widths through 1024px, and no horizontal overflow at 320×568, 375×812, 430×932, 768×1024, 1024×1366, 1366×768, 1440×900, and 1920×1080.
- Functions Emulator integration: creates two synthetic accounts and direct/group conversations, seeds an interrupted deletion job, checks authenticated status recovery, resumes deletion, verifies Firebase Auth removal, profile/private/settings/policy/username removal, sender UID anonymization, peer history retention, active-membership removal, single system notices, and job completion.
- Firebase Hosting Playwright (5 tests): public/legal/support route rendering, `/app` auth guard when config is absent, reachable mobile public navigation with both app entry links, theme persistence, configured headers, and marketing/public/login fit at 320×568, 375×812, 430×932, 768×1024, 1024×1366, 1366×768, 1440×900, and 1920×1080.
- Hosting emulator: route rewrites and configured CSP, HSTS, frame, content-type, and referrer headers are exercised against the built artifact; it does not contact production Firebase.
- GitHub Pages Playwright (2 tests): builds at `/cadux/` and checks the homepage CTA into sign-in plus dynamic app route fallback through `404.html`. Production-origin OAuth remains untested; emulator Google OAuth is covered by the Auth Emulator browser test.

## Verification record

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
