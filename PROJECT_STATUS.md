# Project status

**Updated:** 2026-12-07
**Working branch:** `main`
**Implementation commit:** `797bfa3` (`Add Cadux usernames and account controls`), merged as `31aa926`; username-availability regression test merged as `5d2d7d0`.
**Release scope:** The public site and web application are published through GitHub Pages. Firestore Rules are deployed to `cadux-22a5d`; Cloud Functions remain source-only.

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
