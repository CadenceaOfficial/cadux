# Architecture

## Two route families, one repository

The static `index.html` preserves the established promotional homepage. `site-router.html` is the React entry used by Vite and prepared Firebase Hosting rewrites for public child pages, legal/support pages, and `/app/*`. Public components do not import Firebase. The authenticated messaging module is lazy-loaded only for `/app/*`.

| Route family | Paths | Access |
| --- | --- | --- |
| Promotional homepage | `/` | Public static HTML |
| Public product pages | `/about`, `/features`, `/security`, `/faq`, `/contact`, `/download` | Public |
| Messaging app | `/app`, `/app/login`, `/app/onboarding`, `/app/chat`, `/app/settings`, `/app/profile` | Google account; onboarding and current Terms acceptance; Firestore Rules verify sensitive reads/writes |
| Shared legal documents | `/terms`, `/privacy-policy`, `/security`, `/age-restriction`, `/acceptable-use`, `/community-guidelines`, `/grievance-redressal`, `/account-deletion`, `/data-retention`, `/legal-requests`, `/cookie-policy` | Public placeholder pages |
| Support | `/support`, `/support/help`, `/support/report-a-problem`, `/support/safety` | Public placeholder pages |

`/security` is one shared route. It presents current implementation status and the one security-document placeholder; there is no second security policy route.

## Client and backend boundary

`src/firebase/client.ts` is the single Firebase initialization module. It uses `VITE_*` web app configuration and can connect to Auth/Firestore emulators. No admin SDK or private credential is bundled. `src/firebase/auth.ts` handles Google popup sign-in. `src/firebase/firestore.ts` contains reusable client operations and typed data boundaries.

`AuthContext` treats Firebase's first `onAuthStateChanged` callback as the session restoration boundary. `/app` routes show a loading state until that callback and the UID-scoped Firestore account check finish. The account state is derived from the owner's private adult self-declaration and the current immutable Terms acceptance. A failed Firestore check remains an actionable error state; the UI does not silently return the signed-in user to login or claim onboarding succeeded before a read-back confirms eligibility.

Firestore Rules are the authorization boundary, not React route guards. The rules deny unmatched collections, require current adult self-declaration and Terms acceptance for sensitive operations, enforce conversation membership, restrict policy audit writes, and prevent message edits. Client-provided IDs are checked against the signed-in identity in Rules.

The initial onboarding read of the current Terms acceptance is allowed only for the signed-in UID's deterministic current-policy document path, including while that document is absent. This lets new users distinguish “not accepted yet” from a permission failure without granting list access or access to another user's audit record. Rules remain a local artifact until manually deployed.

## Data model

- `user_private/{uid}` — date of birth and adult self-declaration; readable only by its owner, immutable after onboarding.
- `user_policy_acceptances/{acceptanceId}` — immutable policy version/hash and consent metadata.
- `profiles/{uid}` — display name visible to eligible users by exact ID; no listing.
- `user_settings/{uid}` — light/dark theme.
- `conversations/{conversationId}` — direct/group metadata, member IDs, disappearing-message duration, and a rule-validated preview.
- `conversations/{conversationId}/messages/{messageId}` — sender, plaintext body, server timestamp, and optional expiry timestamp.

Direct conversation IDs are deterministic from the two user IDs. Groups currently support up to seven members because Rules verify an onboarding profile for each initial member within Firestore's per-operation document-access limits. Membership changes are not available to clients.

The web client and a future native client can use the same Firebase project and collection contracts. A trusted API/Cloud Functions layer is still required for server-side AES-GCM/KMS encryption, service-mediated deletion, rate limits, and other server-only operations.

## Theme and hosting

The public site and app share the existing color, typography, icon, and theme tokens. Theme starts from a saved browser preference or system preference; authenticated app preferences also load/save through `user_settings`.

`firebase.json` contains root-path rewrites, CSP and security headers for a future Firebase Hosting target, plus local emulator ports. The GitHub Pages workflow builds the app at `/cadux/`, publishes route-directory entry points, and uses a 404 fallback script for dynamic `/app/*` paths. Firebase Hosting has not been deployed; the Pages workflow deploys from `main` only.
