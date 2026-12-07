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

The messaging app has one-to-one and group conversations, live Firestore updates, profiles, theme settings, message deletion, and disappearing messages. Uploads, Cloud Functions, KMS encryption, and automatic account deletion remain unavailable and are labelled as such in the app.

## Run locally

Use Node.js 20.19+ or 22.12+ and npm. Install dependencies and start the Vite server:

```sh
npm install
npm run dev
```

The marketing homepage works without Firebase configuration. Messaging routes show setup instructions until Firebase client values are provided.

For local Firebase development, copy `.env.example` to `.env.local`. It is configured for the local Auth and Firestore emulators (`demo-cadux-22a5d`). Start them in another terminal:

```sh
firebase emulators:start --project demo-cadux-22a5d --only auth,firestore
```

To connect to the registered production web app locally, set `VITE_USE_FIREBASE_EMULATORS=false`, then fill the public web app values in `.env.local` from Firebase Console → Project settings → Your apps. Do not add service-account credentials or private keys to the web app.

## Checks

```sh
npm run typecheck
npm test
npm run test:rules
npm run test:e2e
npm run build
```

`npm run test:e2e:hosting` builds the site and checks routes, access guards, themes, and responsive layouts against the local Firebase Hosting emulator with configured response headers. `npm run test:all` runs the full local suite. Tests use synthetic data and the demo emulator project.

## Firebase readiness

The Firebase project ID is `cadux-22a5d`. The project has Google Authentication and Firestore configured by the owner; this checkout does not contain the registered web app values, and production Firestore Rules/indexes have not been deployed.

- Copy the Firebase web app values into ignored `.env.local`.
- Add the final site domain to Firebase Authentication's authorized domains and test Google sign-in.
- Review and deploy `firestore.rules` and `firestore.indexes.json` from an authorized environment.
- Configure App Check in Firebase Console, set the public reCAPTCHA Enterprise site key, then enforce it after verifying legitimate traffic.
- Configure Firestore TTL for expiring-message cleanup.
- Keep Cloud Storage, Cloud Functions, KMS-based application encryption, and deletion processing disabled until each service is enabled and reviewed.

The current Terms document is a placeholder. Replace its exact content, increment its version, update its SHA-256 in `src/domain/policies.ts` and `firestore.rules`, and review historical acceptance requirements before enabling production onboarding.

## Hosting and release status

`firebase.json` prepares Firebase Hosting routes and headers for a shared root domain. No Firebase deployment or infrastructure change has been made. The existing GitHub Pages workflow is unchanged and currently publishes only the promotional static files; it does not publish the messaging application. A production host/domain decision and an approved deployment workflow are still required.

Do not deploy or change hosting settings from this feature branch without explicit authorization.

## Project files

- `src/` — TypeScript app, routes, UI, Firebase services, and typed models.
- `index.html`, `css/`, `js/`, `assets/` — preserved promotional website.
- `firestore.rules`, `firestore.indexes.json` — Firestore access rules and query indexes.
- `firebase.json`, `.firebaserc` — local emulator and prepared Firebase Hosting configuration.
- `AUDIT_REPORT.md`, `SECURITY.md`, `ARCHITECTURE.md`, `PROJECT_STATUS.md`, `TESTING.md` — audit and implementation notes.

The website and software are provided under the [MIT License](LICENSE). Inter and Instrument Serif use the SIL Open Font License in `assets/fonts/OFL.txt`.
