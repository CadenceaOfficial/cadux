# Cadux

Cadux contains two connected web experiences in one repository: the existing public promotional website and a Firebase-backed messaging application under `/app`.

[View the current public site](https://cadenceaofficial.github.io/cadux/)

![Cadux social preview](assets/og.png)

## Experiences

- `/` keeps the existing marketing page and its design, assets, animations, preview, and light/dark controls.
- `/about`, `/features`, `/security`, `/faq`, `/contact`, and `/download` are public product pages.
- `/app` is the messaging entry point. It redirects to Google sign-in, then requires onboarding and current Terms acceptance before chat access.
- `/terms`, `/privacy-policy`, `/security`, and the other shared legal routes use placeholder content from one registry in `src/domain/policies.ts`.
- `/support` and `/support/*` are placeholder support pages.

The messaging app has one-to-one and group conversations, live Firestore updates, case-insensitive unique usernames, saved emoji avatars, profile and theme settings, message deletion, and disappearing messages. Usernames are reserved atomically in `usernames/{normalizedUsername}` and are searchable without exposing email addresses. The trusted account-deletion callable and retry trigger are prepared in `functions/`, but are not deployed; the production UI stays disabled until the owner deploys and verifies them. Uploads and KMS-backed server-side encryption remain unavailable.

## Run locally

Use Node.js 20.19+ or 22.12+ and npm. Install dependencies and start the Vite server:

```sh
npm install
npm run dev
```

The marketing homepage works without Firebase configuration. Messaging routes show setup instructions until Firebase client values are provided.

## Android app

The Android build uses a dedicated Vite target: Capacitor packages the local React app shell as `assets/public/index.html`, not the promotional homepage. `npm run android:sync` builds and synchronizes that shell, then checks the packaged entry point, local asset references, and absence of a development-server URL. `npm run android:apk:debug` builds a debug APK; a connected Android device or emulator is required for launch and lifecycle testing.

For local Firebase development, copy `.env.example` to `.env.local`. It is configured for the local Auth and Firestore emulators (`demo-cadux-22a5d`). Start them in another terminal:

```sh
firebase emulators:start --project demo-cadux-22a5d --only auth,firestore,functions
```

To connect to the registered production web app locally, set `VITE_USE_FIREBASE_EMULATORS=false`, then fill the public web app values in `.env.local` from Firebase Console → Project settings → Your apps. Do not add service-account credentials or private keys to the web app.

## Checks

```sh
npm run typecheck
npm test
npm run test:rules
npm run test:e2e
npm run test:deletion
npm run build
```

`npm run test:e2e:hosting` builds the site and checks routes, access guards, themes, and responsive layouts against the local Firebase Hosting emulator with configured response headers. `npm run test:deletion` tests interrupted deletion recovery and conversation preservation using synthetic accounts in local Auth, Firestore, and Functions emulators. `npm run test:all` runs the full local suite. Tests use the demo emulator project and do not contact production Firebase.

## Username and profile behavior

Usernames use 3–20 lowercase ASCII letters, numbers, `_`, and `@`; they must start and end with a letter or number. Case and Unicode compatibility forms normalize before checking. Reserved system/brand prefixes are blocked in both client validation and Firestore Rules. Suggestions are optional choices and are never assigned without confirmation. The saved emoji avatar is stored on `profiles/{uid}` and reused in chat/profile/account controls.

Older accounts without a username are routed through a username-only setup step; their existing age and Terms records are preserved. A username change reserves the new name, updates the profile, and releases the previous reservation in one Firestore transaction.

## Account deletion readiness

The trusted deletion backend marks the account pending, anonymizes historical message sender IDs, removes it from active conversation membership, writes one stable system notice per conversation, preserves peer-visible history, deletes the public profile/private/settings/policy data and releases the username. A Firestore trigger can finish authentication deletion if the callable is interrupted at the final step. The backend-only deletion job retains the UID for retry/status handling; its retention needs review. The web UI enables deletion only for the emulator or a build explicitly configured with `VITE_ACCOUNT_DELETION_ENABLED=true`; do not enable that flag until the Functions and trigger are deployed and verified. Storage is not configured, so no attachment cleanup is claimed. Backup retention must be reviewed separately.

## Firebase readiness

The Firebase project ID is `cadux-22a5d`. The project has Google Authentication and Firestore configured by the owner. The registered web app's public client settings are stored as GitHub repository Actions variables for the Pages build; local `.env.local` values and production Firestore Rules/indexes are not configured by this work.

- Copy the Firebase web app values into ignored `.env.local`.
- Add `cadenceaofficial.github.io` to Firebase Authentication's authorized domains and test Google sign-in after Pages publishes.
- Review and deploy `firestore.rules` and `firestore.indexes.json` from an authorized environment.
- Configure App Check in Firebase Console, set the public reCAPTCHA Enterprise site key, then enforce it after verifying legitimate traffic.
- Configure Firestore TTL for expiring-message cleanup.
- Keep Cloud Storage and KMS-based application encryption disabled until those services are enabled and reviewed. The account-deletion Functions source is local only; deploy it only after project service setup and policy review. Leave `VITE_ACCOUNT_DELETION_ENABLED=false` for builds without the deployed callable and trigger.

The current Terms document is a placeholder. Replace its exact content, increment its version, update its SHA-256 in `src/domain/policies.ts` and `firestore.rules`, and review historical acceptance requirements before enabling production onboarding.

## Hosting and release status

The GitHub Pages workflow builds and publishes both experiences under the existing `/cadux/` project path. Public route directories contain the built app shell, and the custom 404 fallback restores direct visits to dynamic `/app/*` URLs. The build receives the Firebase web app's public client settings from repository Actions variables; no Firebase deployment or infrastructure change is made. `firebase.json` also retains Firebase Hosting routes and headers for a future shared root-domain host.

Publishing changes to the Pages workflow or production requires explicit authorization. The Pages workflow deploys on updates to `main`.

## Project files

- `src/` — TypeScript app, routes, UI, Firebase services, and typed models.
- `index.html`, `css/`, `js/`, `assets/` — preserved promotional website.
- `firestore.rules`, `firestore.indexes.json` — Firestore access rules and query indexes.
- `firebase.json`, `.firebaserc` — local emulator and prepared Firebase Hosting configuration.
- `AUDIT_REPORT.md`, `SECURITY.md`, `ARCHITECTURE.md`, `PROJECT_STATUS.md`, `TESTING.md` — audit and implementation notes.

The website and software are provided under the [MIT License](LICENSE). Inter and Instrument Serif use the SIL Open Font License in `assets/fonts/OFL.txt`.
