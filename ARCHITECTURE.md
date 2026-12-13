# Architecture

## Two route families, one repository

The static `index.html` preserves the established promotional homepage. `site-router.html` is the React entry used by Vite and prepared Firebase Hosting rewrites for public child pages, legal/support pages, and `/app/*`. Public components do not import Firebase. The authenticated messaging module is lazy-loaded only for `/app/*`.

| Route family | Paths | Access |
| --- | --- | --- |
| Promotional homepage | `/` | Public static HTML |
| Public product pages | `/about`, `/features`, `/security`, `/faq`, `/contact`, `/download` | Public |
| Messaging app | `/app`, `/app/login`, `/app/onboarding`, `/app/chat`, `/app/settings`, `/app/profile` | Google account; age self-declaration, Terms acceptance, and username; Firestore Rules verify sensitive reads/writes |
| Shared legal documents | `/terms`, `/privacy-policy`, `/security`, `/age-restriction`, `/acceptable-use`, `/community-guidelines`, `/grievance-redressal`, `/account-deletion`, `/data-retention`, `/legal-requests`, `/cookie-policy` | Public placeholder pages |
| Support | `/support`, `/support/help`, `/support/report-a-problem`, `/support/safety` | Public placeholder pages |

`/security` is one shared route. It presents current implementation status and the one security-document placeholder; there is no second security policy route.

## Client and backend boundary

`src/firebase/client.ts` is the single Firebase initialization module. It uses `VITE_*` web app configuration and can connect to Auth/Firestore emulators. No admin SDK or private credential is bundled. `src/firebase/auth.ts` handles Google popup sign-in. `src/firebase/firestore.ts` contains reusable client operations and typed data boundaries.

`AuthContext` treats Firebase's first `onAuthStateChanged` callback as the session restoration boundary. `/app` routes show a loading state until that callback and the UID-scoped Firestore account check finish. Account states distinguish onboarding, legacy username setup, active use, and a pending deletion. The account check reads the owner's private adult self-declaration and current Terms acceptance; eligible accounts also need a profile with a username. A failed Firestore check remains actionable. If a trusted deletion job exists, the client offers an explicit reauthentication and resume flow rather than allowing the blocked account into chat or onboarding.

Firestore Rules are the authorization boundary, not React route guards. The rules deny unmatched collections, require current adult self-declaration and Terms acceptance for sensitive operations, block users with a deletion job, enforce conversation membership, restrict policy audit writes, reserve usernames atomically, and prevent message edits. Client-provided IDs are checked against the signed-in identity in Rules. The username lookup document contains only a UID and timestamp; users cannot list the lookup collection or read email addresses.

One-to-one conversations resolve usernames through `usernames/{normalizedUsername}`, then read the associated active profile without exposing email. The caller's own profile read is Rules-gated by current onboarding. Conversation IDs are deterministic SHA-256 hashes of the sorted Firebase UIDs, and a Firestore transaction reads or atomically creates that one ID, so both users and retries converge on one conversation. The missing-document probe is allowed only to an eligible account; existing conversation reads still require membership. Conversation creation Rules require an active profile for each member, a creator who is eligible, and no account-deletion job for either direct participant. Active profiles are created only in the validated onboarding batch and clients cannot change `accountStatus`. A trusted callable is not currently required for this client workflow; Rules remain the final authorization boundary.

The initial onboarding read of the current Terms acceptance is allowed only for the signed-in UID's deterministic current-policy document path, including while that document is absent. The same principle applies to username availability: signed-in accounts may read one exact `usernames/{normalizedUsername}` document during onboarding, but may not list the collection. This allows the app to distinguish an available username from a permission failure without exposing a directory. The member-state Rules were deployed to `cadux-22a5d` after the Rules Emulator tests passed; production-authenticated reads and writes remain untested.

## Data model

- `user_private/{uid}` — date of birth and adult self-declaration; readable only by its owner, immutable after onboarding.
- `user_policy_acceptances/{acceptanceId}` — immutable policy version/hash and consent metadata.
- `profiles/{uid}` — the authoritative username, display name, emoji avatar, and account status; exact reads by eligible users only, no listing.
- `usernames/{normalizedUsername}` — case-insensitive unique reservation; created with initial onboarding and changed in a transaction with the profile.
- `user_settings/{uid}` — light/dark theme.
- `conversations/{conversationId}` — direct/group metadata, active member IDs, a deleted-participant count, disappearing-message duration, and a rule-validated preview.
- `conversations/{conversationId}/messages/{messageId}` — sender, plaintext body, server timestamp, and optional expiry timestamp. Trusted deletion replaces a deleted sender ID with the fixed `deleted-account` sentinel and writes one system notice per deletion/conversation.
- `conversations/{conversationId}/memberState/{uid}` — the participant's last-read message ID and server timestamp, readable/writable only by that participant while they remain a member.
- `conversations/{conversationId}/memberState/{uid}/nicknames/{otherUid}` — personal display names scoped to one member and conversation; these do not change a username or public profile.
- `conversations/{conversationId}/memberState/{uid}/hiddenMessages/{messageId}` — append-only personal visibility records; they hide existing messages only from the owning member.

The chat listens to per-member state in Firestore, so read markers, nicknames, and personal hides persist across reloads, sessions, and devices. Opening a conversation records the latest visible message as read; sending also advances the caller's read marker before writing. The sidebar derives the unread dot from the latest incoming message and that member's stored marker. Message grouping, anchored contextual actions, and the full-screen conversation details dialog are client views over these Rules-protected records.
- `account_deletion_jobs/{uid}` — backend-only resumable deletion state; Rules deny client reads and writes. This minimal operational record still includes the UID in its document path and needs a retention policy review.

Direct conversation IDs are deterministic from the two user IDs. Groups currently support up to seven members because Rules verify an onboarding profile for each initial member within Firestore's per-operation document-access limits. Membership changes are not available to clients.

The web client and a future native client can use the same Firebase project and collection contracts. `functions/` contains a callable deletion workflow plus a retried Firestore trigger for the final Auth deletion step. It blocks the account, anonymizes historical message sender references before removing membership, preserves peer-visible history, deletes user profile/private/settings/policy data and the username reservation, then deletes Firebase Auth. The Functions source is not deployed; the production UI remains disabled until deployment and verification. A trusted service is still required for server-side AES-GCM/KMS encryption, rate limits, and other server-only operations.

Conversation lists use a membership-filtered real-time query with a 50-document bound; message history uses a `neverExpires`-filtered real-time query with a 100-document bound. Both use only automatic single-field indexes, then sort the received snapshots locally by their timestamps. This avoids a production failure when composite indexes in the repository have not been deployed. Firestore Rules continue to enforce the member and message-visibility filters. If an account exceeds either bound, Firestore's document-ID order means the returned subset is not guaranteed to contain the newest records; use deployed composite indexes or a trusted paginated query before raising the product limits. Firestore Rules reject list queries for expiring messages because a client timestamp filter cannot prove the server-side `request.time` expiry condition. The chat does not subscribe to the expiring-message query when expiry is off; when expiry is enabled it shows an unavailable state and blocks sends. A trusted expiry-aware message reader is needed before enabling that mode. The Rules remain strict and expired messages are not made list-readable to work around the query limitation.

## Theme and hosting

The public site and app share color, typography, icon, and theme tokens. `css/design-tokens.css` is the single CSS source for the four official brand colors and both theme surfaces; `css/style.css` loads it for the static site and `site-router.html` loads that stylesheet for the React app. Theme starts from a saved browser preference or system preference; authenticated app preferences load/save through `user_settings`. On account changes, the app resets to the system theme while the next account's saved preference loads, avoiding reuse of the previous account's app preference. The supplied transparent logo is retained unchanged as `assets/cadux-logo-source.png`; active brand and PWA assets are proportion-preserving crops derived from it so the visible mark remains legible at small sizes.

`firebase.json` contains root-path rewrites, CSP and security headers for a future Firebase Hosting target, plus local emulator ports. The GitHub Pages workflow builds the app at `/cadux/`, publishes route-directory entry points, and uses a 404 fallback script for dynamic `/app/*` paths. Firebase Hosting has not been deployed; the Pages workflow deploys from `main` only.
