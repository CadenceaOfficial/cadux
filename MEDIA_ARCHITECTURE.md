# Cadux Asynchronous Media-Sharing Architecture (Backblaze B2)

> **Status:** Complete **non-E2EE MVP** implemented across `cadux-media-worker/`, Web (`src/media/*`, `src/components/MediaComponents.tsx`, `src/app/pages.tsx`), and Android (`CaduxMediaPlugin`, `CaduxMediaStore`, `CaduxMediaTransferWorker`, `CaduxFirebaseMessagingService`), verified against unit tests.
> **Security Scope:** Current MVP uses **HTTPS transport + Backblaze SSE-B2 encryption at rest (`AES256`)** with `cadux-media-transport-v1` (authenticated membership, device registration + peer certificates, private version-pinned B2 objects, and strict 7-day / sender-delete / abort purge). **Client-side E2EE (`cadux-media-e2ee-v1`), fingerprint pinning UI, and safety numbers are intentionally postponed to Phase 2.** Never claim current MVP builds are E2EE.

---

## 1. Confirmed Architectural Decisions & Separation

- **Object Storage Provider:** **Backblaze B2** (`https://s3.us-east-005.backblazeb2.com`, region `us-east-005`, bucket `cadux-media-temp`, `Private`, SSE-B2 `AES256`, prefix `tmp/`). Cloudflare R2 is **not** used.
- **Strict Isolation:**
  - Dedicated Worker: `cadux-media-worker/` (`src/index.ts`, `src/handler.ts`, `src/auth.ts`, `src/b2.ts`, `src/firestore.ts`, `src/purge.ts`, `src/cron.ts`, `src/validation.ts`, `src/rateLimit.ts`, `src/types.ts`).
  - Existing push/calling Worker (`cloudflare-worker/`), `conversations/{id}/messages/*`, `src/firebase/outbox.ts`, `calls/*` WebRTC signaling, `firestore.rules`, `firestore.indexes.json`, and `firebase.json` remain **completely untouched**.
  - Temporary media only: Backblaze B2 objects are strictly retained for 7 days (`MEDIA_RETENTION_SECONDS = 604800`) after successful upload completion and deleted automatically only when the 7-day retention expires (or earlier on explicit sender delete, upload abort, 24h abandonment, or account purge). Delivery acknowledgements (`/api/media/ack`), downloads, opens, saves, or views NEVER trigger immediate deletion or shorten/reset `expiresAt`.

### Configurable Operating Limits & Multi-Environment Separation (`cadux-media-worker/wrangler.jsonc`)

- Environments are explicitly separated into `development` (`cadux-media-worker-dev` / `demo-cadux-22a5d` / `cadux-media-dev`), `staging` (`cadux-media-worker-staging` / `cadux-staging` / `cadux-media-staging`), and `production` (`cadux-media-worker` / `cadux-22a5d` / `cadux-media-temp`). See [STAGING_SETUP.md](file:///home/kanha/CADENCEA/Cadux/STAGING_SETUP.md) for the complete staging setup, Backblaze B2 CORS, IAM, secret entry, cleanup, and rollback runbook.
- Reviewable Firestore Security Rules and Indexes drafts for staging are stored separately at [firestore.staging.rules](file:///home/kanha/CADENCEA/Cadux/cadux-media-worker/firestore.staging.rules), [firestore.staging.indexes.json](file:///home/kanha/CADENCEA/Cadux/cadux-media-worker/firestore.staging.indexes.json), [firebase.staging.json](file:///home/kanha/CADENCEA/Cadux/cadux-media-worker/firebase.staging.json), and [.firebaserc](file:///home/kanha/CADENCEA/Cadux/cadux-media-worker/.firebaserc) without touching production rules/indexes or root `.firebaserc`.

| Setting | Env Var | Default |
| --- | --- | --- |
| Max File Size | `MEDIA_MAX_FILE_BYTES` | `52428800` (50 MiB) |
| Multipart Chunk Size | `MEDIA_CHUNK_BYTES` | `5242880` (5 MiB) |
| Undelivered Retention | `MEDIA_RETENTION_SECONDS` | `604800` (7 days) |
| Abandoned Upload Timeout | `MEDIA_UPLOAD_ABANDON_SECONDS` | `86400` (24 hours) |
| Stale Device Cutoff | `MEDIA_DEVICE_STALE_SECONDS` | `2592000` (30 days) |
| Presigned Upload TTL | `MEDIA_PRESIGN_UPLOAD_TTL_SECONDS` | `900` (15 min) |
| Presigned Download TTL | `MEDIA_PRESIGN_DOWNLOAD_TTL_SECONDS` | `300` (5 min) |
| Cron Phase Item Cap | `MEDIA_CRON_MAX_ITEMS_PER_PHASE` | `50` (`10` in staging/dev) |
| Cron Subrequest Budget Guard | `MEDIA_CRON_SUBREQUEST_BUDGET` | unset (`40` in staging/dev for Free tier safety) |
| Localhost CORS Dev Override | `ALLOW_LOCALHOST_ORIGINS` | unset in prod (`"true"` in dev/staging) |
| Auth Revocation Check | `ENFORCE_AUTH_REVOCATION_CHECK` | `"true"` (`"false"` in local emulator dev) |

---

## 2. Queue Isolation, Metadata Privacy & Future Firestore Rules Model

- **Server-Generated Media IDs & Collision-Free Queues:**
  - `POST /api/media/upload/init` ignores caller-chosen IDs and always generates a 128-bit CSPRNG `mediaId` (`med_<ts>_<hex>`).
  - Top-level queue documents (`media_expiry_queue/${conversationId}:${mediaId}`, `media_upload_timeouts/${conversationId}:${mediaId}`, `media_purge_jobs/${conversationId}:${mediaId}`, and `media_internal_state/${conversationId}:${mediaId}`) use composite collision-free IDs (`conversationId:mediaId`) and `currentDocument: { exists: false }` creation preconditions.
- **Shared vs Private Data Split (Supporting Future Firestore Rules Without Metadata Leaks):**
  - `conversations/{conversationId}/mediaMessages/{mediaId}` (safe for authorized conversation members to read under future rules): stores **only** `mediaId`, `conversationId`, `senderId`, `mediaCategory`, `encryptedMetadata` (mandatory ciphertext envelope for filename/mimeType/caption/thumbnail/dimensions/duration), `plaintextSizeBytes`, `encryptedSizeBytes`, `chunkSizeBytes`, `partCount`, `ciphertextSha256`, `plaintextSha256`, `encryptionHeader` (algorithm + `baseNonceB64` only, **no `wrappedKeys`**), `targetUids`, `pendingDeviceCount`, `status`, `createdAt`, `expiresAt`, `purgedAt`. **Never** contains `originDeviceId`, `originFcmTokenHash`, `targetKeys`, `wrappedKeys`, `fileName`, `mimeType`, or raw B2 keys.
  - `conversations/{conversationId}/mediaMessages/{mediaId}/deviceDeliveries/{uid:deviceId}`: stores per-device delivery state and that device's private `wrappedKey`. Future Firestore Rules **must restrict reads strictly to `resource.data.uid == request.auth.uid`** (never readable by peers).
  - Worker-only internal collections (future Firestore Rules **must set `allow read, write: if false;`**):
    - `media_internal_state/{conversationId:mediaId}` (B2 `b2ObjectKey`, `b2UploadId`, `b2VersionId`, `b2ETag`, `originDeviceId`, `originFcmTokenHash`, `targetHandles`)
    - `media_target_handles/{tgt_...}` (opaque handle → `{ uid, deviceId }` reverse mapping)
    - `media_expiry_queue/{...}`, `media_upload_timeouts/{...}`, `media_purge_jobs/{...}`, `media_dead_letter/{...}`, `media_cron_checkpoints/{...}`
  - User-private subcollections (future Firestore Rules: owner-read only or Worker-mediated `allow write: if false`):
    - `users/{uid}/devices/{deviceId}` (contains `deviceLabel`, `fcmTokenHash`, `platform`, `lastActiveAt`, pinned `identityKeySpkiB64`, `publicKeySpkiB64`, opaque `targetHandle`, `keyVersion`, `status`)
    - `users/{uid}/mediaRecovery/current`
    - `users/{uid}/mediaChallenges/{challengeId}`
- **Opaque Target Handles & Peer Certificates:**
  - `POST /api/media/targets` and `POST /api/media/pending-grants` return only opaque `targetHandle` (`tgt_<24hex>`) / `rec:<uid>`, public keys, `identityKeyFingerprint`, and `peerCertificate` (`cadux-device-cert-v1`) — never peer `deviceId`, `deviceLabel`, `lastActiveAt`, `fcmTokenHash`, registration challenges, or challenge-bound `keySignatureB64`.

---

## 3. Backblaze B2 Version Integrity & Multipart Hardening

1. **Exact `VersionId` Pinning & Strict SSE-B2 (`b2.ts`, `handler.ts`):**
   - `handleUploadComplete` runs `headObject` and refuses completion (claiming via `claimMediaForPurge(..., mode: "complete_validation_abort")` before purging) unless `head.exists`, `head.versionId` is non-empty, `head.eTag` is present, `head.contentLength === encryptedSizeBytes`, and `head.serverSideEncryption === "AES256"` (non-null). Backblaze B2 S3 documentation specifies `x-amz-server-side-encryption: AES256` on `HeadObject` for SSE-B2 objects; live staging verification against `cadux-media-temp` is still required before production rollout.
   - `b2.presignDownload` **requires** `VersionId: b2VersionId` on `GetObjectCommand` and clamps TTL to remaining media lifetime before `expiresAt`. Reusing an un-expired `single_put` URL after `/upload/complete` creates a new version in B2 that recipients **cannot** fetch; `deleteObjectAllVersions` purges all versions (`Versions` + `DeleteMarkers`) on 7-day expiry, sender delete, abort, or abandonment.
2. **Multipart Size Enforcement (`handler.ts`, `validation.ts`):**
   - `POST /api/media/upload/part-url` requires an integer `contentLength` strictly equal to `expectedPartSizeBytes` (`chunkBytes` for parts `1..N-1`, exact remainder for final part `N`).
   - Any failure between `createMultipartUpload` and Firestore commit during `/upload/init` immediately aborts the multipart upload.
   - `handleUploadComplete` verifies every part's existence, actual B2 byte size, and ETag via `listUploadedParts` **before** calling `completeMultipartUpload`.

---

## 4. Device Identity, Challenges, Bootstrap Assumption & Limitations

- **Single-Use Challenge, Peer-Verifiable Certificates & Identity Pinning:**
  - `POST /api/devices/challenge` issues 120-second single-use challenges consumed atomically inside Firestore transactions for `/api/devices/register` (`device_register` / `device_rotate_identity`, also allocating/returning `targetHandle`) and `/api/devices/recovery-key` (`recovery_register`).
  - `/api/devices/register` requires and verifies `peerCertificate` (`version: "cadux-device-cert-v1"`) whose canonical payload (`cadux-device-cert-v1:${uid}:${targetHandle}:${identityKeyFingerprint}:${publicKeySpkiB64}:${keyVersion}`) is signed by the device's ECDSA P-256 identity key. Peers verify the signature directly from `identityKeySpkiB64` returned by `/api/media/targets` and `/api/media/pending-grants` without ever seeing `deviceId` or registration nonces. (`handleRegisterRecoveryKey` also stores `identityKeyFingerprint` and verifies optional `peerCertificate` when supplied.)
  - Reserved device IDs (`__recovery__`, `__awaiting_key__`, `__.*__`, `tgt_*`, `rec:*`, `:`) are rejected. Revoked devices are permanently blocked.
  - Existing devices require strictly increasing `keyVersion > previousVersion` and pin `identityKeySpkiB64`; changing `identityKeySpkiB64` requires `device_rotate_identity` + `previousIdentitySignatureB64` signed by the previously trusted identity key.
  - Recovery-key registration requires signature verification under an already-trusted active device's pinned identity key (or prior recovery authority rotation) and strict monotonic `keyVersion`.
- **First-Device Identity Bootstrap Assumption & Limitation:**
  - The user's **initial** device registration (and enrolling an additional new `deviceId` on an existing account) relies on Trust-On-First-Use (TOFU) authenticated by a valid Firebase ID token (verified against Identity Toolkit `accounts:lookup` for `disabled` and `tokensValidAfterTime`/`validSince`).
  - A self-signed `cadux-device-cert-v1` certificate proves possession of the corresponding ECDSA identity private key and binds the advertised metadata, **not** third-party trust. Because Cadux does not yet have hardware key attestation or Key Transparency, an attacker with a valid, non-revoked Firebase ID token could enroll a new device. Clients **must** pin `identityKeyFingerprint` per `targetHandle`, raise explicit key-change / new-device warnings, and provide out-of-band safety-number verification before claiming true E2EE.

---

## 5. Transaction Consistency, FCM Privacy & Bounded Cron Pagination

- **State Transitions, Transactional Claiming & Purge Recovery:**
  - `handleUploadInit` revalidates sender eligibility, conversation membership, `disappearingAfterSeconds <= 0`, active non-stale origin device, target device active state/key versions, and recovery keys inside `beginFirestoreTransaction` before committing upload metadata (and aborts any created B2 multipart upload on conflict or authorization mismatch).
  - Cron Phases 2 & 3 (`abandon_timeout`, `expired`) and `/upload/complete` invalid-object aborts (`complete_validation_abort`) must call `claimMediaForPurge` first, transactionally claiming `mediaDoc` into `status: "purging"` with a CSPRNG `purgeJobToken` and `currentDocument: { exists: false }` on `media_purge_jobs` before `executeB2PurgeJob` may delete B2 objects.
  - `handleUploadComplete` enforces `abandonAt` (`410 upload_window_elapsed`) both pre-B2 and inside its transaction, requires `status === "uploading"` -> `"available"`, and never sends FCM if Cron, abort, or delete claimed the record first; conversely, Cron abandonment skips any record already in `"available"` or `"purging"`.
  - `handleUploadAbort`, `handleDeliveryAck`, and `handleSenderDelete` execute state transitions inside Firestore transactions with `currentDocument: { updateTime }` preconditions, checking every `commitWrites()` result. `/api/media/ack` updates `pendingDeviceCount` and delivery status (`"acked"`) idempotently without purging B2 objects or modifying `expiresAt`.
  - `handleSenderDelete` rejects duplicate deletion when `status === "purging"` (`409 already_purging`) and returns `409` after 5 conflicted attempts without touching B2.
  - `executeB2PurgeJob` verifies `mediaDoc` is in `"purging"` with matching `purgeJobToken` before calling B2 delete, clears `wrappedKey: null` across **all** `deviceDeliveries` documents (including `"standby"` `__recovery__` targets and `"claimed"`/`"acked"` records), and only deletes `media_purge_jobs` when `mediaDoc` / `media_internal_state` finalization commits; transient failures retry internally only on transaction conflicts and otherwise schedule `nextRetryAt` backoff up to `MAX_PURGE_ATTEMPTS = 10` before quarantining to `media_dead_letter`. (`handleClaimDeviceDelivery` also clears `wrappedKey: null` when consuming a `"pending"` recovery entry.)
- **Fail-Closed FCM Notifications:**
  - `handleUploadComplete` re-reads current conversation membership inside its transaction before dispatch.
  - `dispatchMediaAvailableFcm` suppresses delivery on any Firestore lookup error (`user_settings`, `memberState`, `account_deletion_jobs`) or when `notificationsEnabled === false`, `muted === true`, `locked === true`, or `deletedAt != null`. When `showMessagePreview === false`, only generic non-identifying wakeup fields (`mediaCategory: "attachment"`, `conversationTitle: "Cadux"`, `link: "/app"`) are sent.
- **Cursor-Paginated Maintenance & Budgets (`cron.ts`):**
  - Phases 1–3 (`media_purge_jobs`, `media_upload_timeouts`, `media_expiry_queue`) query with `orderBy: [timeField ASC, __name__ ASC]` and `startAt(..., before: false)` cursors capped at 50 items per phase per run, persisting progress in `media_cron_checkpoints/maintenance`. Malformed/repeatedly failing records are quarantined or moved to backoff rather than starving items past #50.
  - Phase 4 (`media_expiry_queue` stale/deleted check) and Phase 5 (`account_deletion_jobs` key scrubbing) read one bounded `pageSize = 25` page per run via `nextPageToken` and surface query errors in `phaseErrors` instead of swallowing failures.
  - `POST /api/devices/unregister` paginates across all conversations and `mediaMessages` pages.
- **Additional Hardening & Known Scope Notes:**
  - Rate limiting (`rateLimit.ts`) protects `/api/devices/challenge`, `/register`, `/recovery-key`, `/api/media/upload/init`, and `/part-url` per isolate; pair with Cloudflare edge Rate Limiting rules in production for cross-PoP enforcement.
  - Firebase service account IAM must permit Identity Toolkit `accounts:lookup` (`identitytoolkit` scope) in live environments so token revocation and disabled-account enforcement operate without `503`/`401` rejections.
  - Strict ASN.1 DER parsing (`auth.ts`), minimal unauthenticated `/health`, integer bounds on numeric metadata, and explicit `ALLOW_LOCALHOST_ORIGINS` gating on CORS are enforced.

---

## 6. Non-E2EE MVP Client Integration (`cadux-media-transport-v1`)

To deliver reliable WhatsApp-style asynchronous media sharing first without faking E2EE:

- **Worker Mode (`cadux-media-worker/src/types.ts`, `validation.ts`, `handler.ts`):**
  - Accepts explicit `encryption.version = "cadux-media-transport-v1"` (`payloadCipher: "NONE-HTTPS-SSE-B2"`, `keyWrapAlg: "NONE"`) with `mediaMetadata` (`fileName`, `mimeType`, optional `caption`, `durationMs`, `width`, `height`), while keeping `cadux-media-e2ee-v1` validators intact for Phase 2.
  - Allows offline-enrolled / new conversation members to claim `cadux-media-transport-v1` deliveries directly via `POST /api/media/claim-device` without recovery keys.
- **Web Application (`src/domain/media.ts`, `src/media/*`, `src/firebase/mediaFirestore.ts`, `src/components/MediaComponents.tsx`, `src/app/pages.tsx`):**
  - Separate upload (`enqueueMediaUpload` with XHR progress, pause/abort, retry, and 5 MiB resumable multipart via `/upload/status`) and download (`enqueueMediaDownload` with `ReadableStream` progress, `/claim-device` recovery, SHA-256 verification, and ACK only after durable storage).
  - Persistent local media cache in IndexedDB (`cadux-media-local-db`), inline previews/lightbox, Shared Files sidebar (`SharedFilesSidebarPanel`), ChatDetails gallery (`DetailsSharedMediaSection`), drag-and-drop, and auto-reconcile on conversation load / `online` / `visibilitychange`.
- **Android Application (`CaduxMediaPlugin.java`, `CaduxMediaStore.java`, `CaduxMediaTransferWorker.java`, `CaduxFirebaseMessagingService.java`):**
  - Native `ACTION_OPEN_DOCUMENT` picker (`pickMedia`), app-private storage under `filesDir/cadux_media` backed by SQLite `cadux_media.db`, chunked `HttpURLConnection` transfers bypassing browser CORS, `FileProvider` external opening (`openMediaExternally`), `MediaStore.Downloads` export (`saveMediaToDownloads`), `media_available` FCM handling, and WorkManager (`CaduxMediaTransferWorker`) background download & ACK sync.
- **Staging Notes:** Web browser direct `PUT` uploads against `cadux-media-staging` require applying `cadux-media-worker/b2-cors.staging.json` with a bucket-admin B2 key; Android native uploads bypass CORS cleanly.

