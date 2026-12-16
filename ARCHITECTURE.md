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

## Native Android incoming-call launch

## Incoming-call delivery pipeline

The Android incoming-call path is a data-only FCM HTTP v1 message sent by the Cloudflare Worker. The Worker authenticates the caller's Firebase ID token, verifies ownership of the server-timestamped `calls/{callId}` record, checks that it is still ringing and within the 45-second ring window, then reads caller presentation, recipient preferences/member state, and the recipient's current FCM token records in parallel. The access token is isolate-cached. It sends Android messages at `HIGH` priority with only the remaining call-ring lifetime as TTL and no shared collapse key, so a later call cannot replace a distinct pending call.

For each stage, client and Worker logs include `callId`, wall-clock timestamp and duration where meaningful. Android logs also include `elapsedRealtime`, FCM sent time, original/delivered priority, notification-post time, and full-screen activity creation. Token refresh writes use server timestamps, replace/delete the previous hashed token document in one Firestore commit, and now log a hashed document ID plus success/failure timing (never the raw token). The Worker records the FCM message ID and request duration, removes invalid/unregistered token documents, retries one transient FCM failure, and releases its incoming-call idempotency lock after unresolved failures so the caller's bounded retry can retry dispatch. Android's existing call-ID handling suppresses duplicate incoming UI after an acknowledgement-loss retry.

`FirebaseMessagingService.onMessageReceived()` validates the payload's local expiry and duplicate/active-call state, then posts the native incoming-call notification before starting the Firestore reconciliation request on a background executor. That reconciliation can dismiss a cancelled or otherwise terminal call, but cannot hold up display. No React/WebView initialization is on the notification path. This preserves the call-only lock-screen flow and existing WebRTC signaling.

The structured stages support locating future delays: client/call-record/Worker/FCM-accept timing is visible in application and Worker logs; `RemoteMessage.getSentTime()` to Android receipt indicates FCM transit; Android receipt to notification post and full-screen activity creation are measured using device elapsed time. Cross-device wall-clock subtraction is approximate and must account for device clock skew. No production delivery latency is asserted until a release is deployed and observed on physical recipient devices.

Incoming-call Accept and Decline notification actions are explicit package-scoped `PendingIntent`s handled by `CaduxCallActionReceiver`; call and conversation IDs travel only in validated Intent extras, not as WebView navigation URLs. Accept uses a single-use native handoff and does not dismiss Keyguard. When accepted over a locked device, `MainActivity` shows over Keyguard, keeps its WebView hidden until `/app/chat` is ready, and enables a call-only DOM mode while the system keyguard remains in place. The normal React application root is hidden; only the call overlay rendered to the document body remains interactive. Message is a separate private action that requests normal Keyguard authentication before opening its conversation.

## Optional Android background operation

FCM remains the primary incoming-call alert mechanism. Cadux does not keep an idle foreground service running. The existing `CaduxActiveCallService` runs only for an active call, displays its ongoing notification, and declares microphone/camera foreground-service types only when the corresponding active call and permissions require them. Removing the app task from Recents does not request that this service stop; Android/OEM process and battery policy still govern survival. The service is deliberately `START_NOT_STICKY`: after process death, replaying an old microphone/camera service intent could violate background-start restrictions and would not restore the WebRTC session. FCM and the call expiry/status flows remain the recovery path for incoming calls.

Settings offers an optional guide to Android App info → Battery usage → Unrestricted. Cadux only opens the system app-details screen and reads `PowerManager.isIgnoringBatteryOptimizations`; it does not request the special battery-optimization exemption, grant settings silently, or promise delivery when Android force-stops or restricts the app. The user changes this setting themselves, and may see different labels by OEM/version.

`MainActivity.onCreate()` handles the original cold-start Intent after Capacitor plugins and the WebView route client are configured; `onNewIntent()` handles calls delivered to a running activity. Dispatch waits for the local packaged app route to finish loading. Vite packages the route shell and `call-recovery.html`; Android sync must preserve the generated `index.html` and public assets. Native WebView callbacks log main-frame URL and error details. A first-run/version full-screen-intent prompt uses Android 14's permission status and official settings screen; the standard notification permission remains a separate setting. Neither permission is silently granted.

The native call overlay, Keyguard transitions, audio focus, notifications, and manufacturer-specific lock screens still require physical-device validation; browser/emulator WebRTC tests do not prove those Android behaviors.

## Theme and hosting

The public site and app share color, typography, icon, and theme tokens. `css/design-tokens.css` is the single CSS source for the four official brand colors and both theme surfaces; `css/style.css` loads it for the static site and `site-router.html` loads that stylesheet for the React app. Theme starts from a saved browser preference or system preference; authenticated app preferences load/save through `user_settings`. On account changes, the app resets to the system theme while the next account's saved preference loads, avoiding reuse of the previous account's app preference. The supplied transparent logo is retained unchanged as `assets/cadux-logo-source.png`; active brand and PWA assets are proportion-preserving crops derived from it so the visible mark remains legible at small sizes.

`firebase.json` contains root-path rewrites, CSP and security headers for a future Firebase Hosting target, plus local emulator ports. The GitHub Pages workflow builds the app at `/cadux/`, publishes route-directory entry points, and uses a 404 fallback script for dynamic `/app/*` paths. Firebase Hosting has not been deployed; the Pages workflow deploys from `main` only.
