# Cadux Media Staging Infrastructure Setup & Runbook

> **Current Status (Staging Deployed & Verified):**
> - **Staging Worker URL:** `https://cadux-media-worker-staging.cadenceaofficial-ai.workers.dev` (deployed via `wrangler deploy --env staging` with secrets `B2_APPLICATION_KEY_ID`, `B2_APPLICATION_KEY`, `FIREBASE_SERVICE_ACCOUNT_JSON` and `*/15 * * * *` Cron trigger)
> - **Backblaze B2 Staging (`cadux-media-staging`):** CORS rules from [b2-cors.staging.json](file:///home/kanha/CADENCEA/Cadux/cadux-media-worker/b2-cors.staging.json) applied and verified via `GetBucketCors`.
> - **Firebase Staging (`cadux-staging`):** [firestore.staging.rules](file:///home/kanha/CADENCEA/Cadux/cadux-media-worker/firestore.staging.rules) and [firestore.staging.indexes.json](file:///home/kanha/CADENCEA/Cadux/cadux-media-worker/firestore.staging.indexes.json) deployed to `cadux-staging`.
> - **Android Staging Install Prerequisite:** Local `android/app/google-services.json` currently targets `cadux-22a5d`. Building an Android APK pointed at `cadux-staging` requires temporarily placing `cadux-staging`'s `google-services.json` (uncommitted) and staging `.env.local` (`VITE_FIREBASE_*` + `VITE_MEDIA_WORKER_URL=https://cadux-media-worker-staging.cadenceaofficial-ai.workers.dev`), running `npm run android:apk:debug`, and installing `android/app/build/outputs/apk/debug/app-debug.apk`.
> - **Production Untouched:** `cadux-22a5d`, `cadux-media-temp`, root `firestore.rules`, root `firestore.indexes.json`, and `cloudflare-worker/` remain unmodified.
> **Security Reminder:** **Current MVP uses HTTPS transport + Backblaze SSE-B2 at rest (NOT E2EE).** Full client E2EE (`cadux-media-e2ee-v1`), fingerprint pinning, and safety-number UI are scheduled for a future release.

---

## 1. Environment Separation Overview

| Environment | Worker Name | Firebase Project | Backblaze B2 Bucket & Prefix | Purpose |
| --- | --- | --- | --- | --- |
| **Development** (`--env development`) | `cadux-media-worker-dev` | `demo-cadux-22a5d` (Emulators) | `cadux-media-dev` / `tmp/` | Local development (`npm --prefix cadux-media-worker run dev`), localhost CORS enabled, Cron disabled (`[]`) |
| **Staging** (`--env staging`) | `cadux-media-worker-staging` | `cadux-staging` (Dedicated staging project) | `cadux-media-staging` / `tmp/` | Non-production live B2 + Firebase + FCM integration validation (`*/15 * * * *` Cron, 100% traces) |
| **Production** (`--env production` / default) | `cadux-media-worker` | `cadux-22a5d` | `cadux-media-temp` / `tmp/` | Production messaging media Worker (untouched; **do not use for staging tests**) |

- **Existing Push/Calling Worker (`cloudflare-worker/`):** Stays completely separate (`cadux-push-worker`) and untouched.
- **Account-Deletion Functions (`functions/`):** Remain unchanged until staging account-deletion integration is explicitly tested and approved.

---

## 2. Responsibility Matrix (Autonomy vs. User Action / Credentials)

| Step | Owner | Status |
| --- | --- | --- |
| Hardened `b2.ts` Backblaze S3 client & retry/pagination guards | Agent | **COMPLETE** |
| Isolated `cadux-media-worker/wrangler.jsonc` (`development`, `staging`, `production`) + `wrangler types` | Agent | **COMPLETE** |
| Cron subrequest budget & configurable phase caps (`cron.ts`) | Agent | **COMPLETE** |
| Draft `cadux-media-worker/firestore.staging.rules`, `firestore.staging.indexes.json`, `firebase.staging.json` | Agent | **PREPARED — AWAITING REVIEW** |
| Draft `cadux-media-worker/b2-cors.staging.json` | Agent | **PREPARED — AWAITING ACTION** |
| Live staging test harness (`tests/media-staging.integration.test.ts`) + Emulator Rules test (`tests/firestore.staging.rules.test.ts`) | Agent | **COMPLETE (Emulator runnable; Live awaiting staging creds)** |
| Create dedicated Backblaze B2 staging bucket (`cadux-media-staging`) & staging App Key | **User** | **AWAITING USER ACTION** |
| Dedicated Firebase staging project (`cadux-staging`) created; configure Auth, Firestore & Service Account | **User** | **PROJECT CREATED — CONFIG/CREDENTIALS PENDING** |
| Enter Worker secrets (`wrangler secret put ... --env staging`) securely | **User** | **AWAITING USER ACTION** |
| Authorize deployment of staging Worker and staging Firestore rules/indexes | **User** | **AWAITING APPROVAL** |

---

## 3. Backblaze B2 Staging Configuration

> **Existing resources check:** Production uses `cadux-media-temp` (`us-east-005`). Do **not** point staging tests at `cadux-media-temp`.

### Create Dedicated Staging Bucket & Key (Manual User Action in Backblaze B2 Console)
1. Sign in to **Backblaze B2** -> **Buckets** -> **Create a Bucket**:
   - **Bucket Unique Name:** `cadux-media-staging` (or update `env.staging.vars.B2_BUCKET` in `cadux-media-worker/wrangler.jsonc` if your globally unique name differs)
   - **Files in Bucket are:** `Private`
   - **Default Encryption:** `SSE-B2` (`AES256`) enabled
   - **Object Lock:** `Disabled`
   - **Lifecycle Settings:** `Keep all versions` (matches production behavior; Worker `deleteObjectAllVersions()` hard-deletes all `Versions` and `DeleteMarkers`)
2. Verify S3 endpoint for region `us-east-005`: `https://s3.us-east-005.backblazeb2.com`.
3. Create a dedicated **Application Key** scoped ONLY to `cadux-media-staging`:
   - **Capabilities required by `cadux-media-worker`:**
     - `listFiles` (`ListObjectsV2`, `ListParts`, `ListObjectVersions`)
     - `readFiles` (`GetObject`, `HeadObject`)
     - `writeFiles` (`PutObject`, `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`)
     - `deleteFiles` (`DeleteObjects` by `VersionId`, `AbortMultipartUpload`)
   - Do **not** grant `deleteBuckets`, `writeBucketEncryption`, or keys scoped to production `cadux-media-temp`.
4. **Apply Browser CORS Rules** to `cadux-media-staging` (required so Web clients can `PUT` parts directly to presigned URLs and read response `ETag` + `x-amz-server-side-encryption` headers):
   ```bash
   AWS_ACCESS_KEY_ID=<MASTER_OR_BUCKET_ADMIN_KEY_ID> \
   AWS_SECRET_ACCESS_KEY=<MASTER_OR_BUCKET_ADMIN_APP_KEY> \
   aws s3api put-bucket-cors \
     --bucket cadux-media-staging \
     --cors-configuration file://cadux-media-worker/b2-cors.staging.json \
     --endpoint-url https://s3.us-east-005.backblazeb2.com
   ```
   *(Review origins inside `cadux-media-worker/b2-cors.staging.json` before applying.)*

### Backblaze B2 S3 API Nuances Verified in `src/b2.ts`
- `S3Client` forces path-style addressing (`forcePathStyle: true`), sets `requestChecksumCalculation: "WHEN_REQUIRED"` and `responseChecksumValidation: "WHEN_REQUIRED"` (required for AWS SDK v3.729+ compatibility with B2 presigned URLs), and enables `maxAttempts: 4` for transient `429`/`500`/`503` backoff.
- Single `PUT` presigns sign `x-amz-server-side-encryption: AES256` and `Content-Type: application/octet-stream`; clients must send those exact headers.
- `handleUploadComplete()` strictly verifies `head.serverSideEncryption === "AES256"` and rejects `null` or unencrypted objects.
- `deleteObjectAllVersions()` enumerates bounded pages (`ListObjectVersionsCommand`) and calls `DeleteObjectsCommand` with explicit `VersionId` entries (plus delete markers), avoiding bare `DeleteObject` calls that leave empty delete markers.

---

## 4. Firebase Staging Project & Least-Privilege IAM Setup

> **Existing projects note:** `cadux-22a5d` remains the untouched production project. Dedicated non-production Firebase staging project `cadux-staging` has been created by the user and is bound in `cadux-media-worker/.firebaserc`.

### Configure Staging Project (`cadux-staging`) (Manual User Action)
1. Confirm you are targeting the dedicated non-production project `cadux-staging` (already configured in `env.staging.vars.FIREBASE_PROJECT_ID`, `ALLOWED_ORIGINS`, `b2-cors.staging.json`, `.env.staging.example`, and `cadux-media-worker/.firebaserc`).
2. Enable required Google Cloud APIs on `cadux-staging`:
   - Cloud Firestore API (`firestore.googleapis.com`)
   - Identity Toolkit API (`identitytoolkit.googleapis.com`)
   - Firebase Cloud Messaging API (`fcm.googleapis.com`)
3. Provision **Cloud Firestore** database `(default)` (Native/Standard mode, private production rules initially locked down).
4. Enable **Firebase Authentication** -> Sign-in method: **Email/Password** (for automated staging integration accounts) and/or **Google** (for staging Web/Android apps). Create 4 dedicated synthetic test accounts in staging Auth (`alice`, `bob`, `carol`, `eve` — never real user emails).
5. Create a dedicated least-privilege **Service Account** for `cadux-media-worker-staging` in GCP IAM (e.g., `cadux-media-worker-staging@cadux-staging.iam.gserviceaccount.com`) — **do NOT grant `roles/owner` or `roles/editor`**:
   - **Firestore read/write/transactions:** `roles/datastore.user`
   - **Auth revocation/disabled check (`accounts:lookup`):** `roles/firebaseauth.viewer`
   - **FCM v1 send:** Custom role or `roles/firebasecloudmessaging.admin` granting `cloudmessaging.messages.create`
6. Download the staging service account JSON key to a local path **outside Git** (never commit it; `*service-account*.json` is git-ignored).

---

## 5. Firestore Security Rules & Indexes (Drafts — Review Before Deploy)

Draft files prepared without altering production `firestore.rules` or `firestore.indexes.json`:
- **Rules Draft:** `cadux-media-worker/firestore.staging.rules`
- **Indexes Draft:** `cadux-media-worker/firestore.staging.indexes.json`
- **Firebase Config:** `cadux-media-worker/firebase.staging.json` and `cadux-media-worker/.firebaserc` (`default` / `staging` -> `cadux-staging`)

### Index Coverage Summary
- **Composite / Collection-Group Indexes (`firestore.staging.indexes.json`):**
  - Preserves existing `calls`, `messages`, and `connections.viewerId` indexes.
  - `mediaMessages` (`COLLECTION`): `(status ASC, createdAt DESC)` and `(status ASC, expiresAt ASC)`.
  - `deviceDeliveries` (`COLLECTION`): `(uid ASC, status ASC, createdAt ASC)`.
  - `deviceDeliveries` (`COLLECTION_GROUP` + `fieldOverrides` on `uid`): `(uid ASC, status ASC, createdAt ASC)` and `(uid ASC, deviceId ASC, status ASC, createdAt ASC)` for cross-conversation offline recovery/download sync.
  - `devices` (`COLLECTION`): `(status ASC, lastActiveAt DESC)`.
  - `account_deletion_jobs` (`COLLECTION`): `(status ASC, createdAt ASC)`.
- **Automatic Single-Field Indexes (intentionally omitted from JSON because Firebase CLI rejects redundant single-field composite definitions):**
  - `media_purge_jobs`: `nextRetryAt <= nowIso ORDER BY nextRetryAt ASC, __name__ ASC`
  - `media_upload_timeouts`: `abandonAt <= nowIso ORDER BY abandonAt ASC, __name__ ASC`
  - `media_expiry_queue`: `expiresAt <= nowIso ORDER BY expiresAt ASC, __name__ ASC`
  - `conversations`: `memberIds ARRAY_CONTAINS uid ORDER BY __name__ ASC`

### Validate Staging Rules Locally (Firestore Emulator)
```bash
npm --prefix cadux-media-worker run test:rules:staging
```

### Deploy Draft Rules & Indexes to Staging Only (After Explicit Approval)
```bash
firebase deploy \
  --config cadux-media-worker/firebase.staging.json \
  --only firestore:rules,firestore:indexes \
  --project cadux-staging
```

---

## 6. Cloudflare Worker Staging Configuration & Secrets

### Configuration Verified in `cadux-media-worker/wrangler.jsonc`
- **Worker Name (`--env staging`):** `cadux-media-worker-staging`
- **Account:** Verify `npx wrangler whoami` shows the intended Cloudflare account before deploying.
- **Compatibility:** `compatibility_date: "2026-12-22"`, `compatibility_flags: ["nodejs_compat"]`.
- **Observability:** JSON structured logs (`head_sampling_rate: 1`), Traces enabled (`head_sampling_rate: 1` in staging; `0.1` in production).
- **Cron Trigger:** `*/15 * * * *`.
- **Subrequest & Resource Strategy:**
  - `MEDIA_CRON_MAX_ITEMS_PER_PHASE`: `"10"` and `MEDIA_CRON_SUBREQUEST_BUDGET`: `"40"` in `env.staging` so Cron sweeps stay under Cloudflare Workers Free's 50-subrequest limit while persisting checkpoints cleanly across runs. On **Workers Paid** (1,000+ subrequests), raise these in `wrangler.jsonc` (`"50"` / `"800"`).
- **Rate Limiting:** Per-isolate sliding window in `src/rateLimit.ts`. Before public production launch, also add Cloudflare WAF Edge Rate Limiting rules for `/api/devices/*`, `/api/media/upload/init`, and `/api/media/upload/part-url`.

### Enter Secrets Securely (NEVER pass secret values on command lines or chat)

#### Option A — Remote Deployed Staging Worker (`--env staging`)
Run interactively inside `cadux-media-worker/`:
```bash
cd cadux-media-worker
npx wrangler secret put B2_APPLICATION_KEY_ID --env staging
npx wrangler secret put B2_APPLICATION_KEY --env staging
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON --env staging
```
*(When prompted for `FIREBASE_SERVICE_ACCOUNT_JSON`, paste the compact single-line JSON contents of your staging service account file.)*

#### Option B — Local Dev Against Staging (`wrangler dev --env staging`)
1. Copy `cadux-media-worker/.dev.vars.staging.example` to `cadux-media-worker/.dev.vars.staging` (git-ignored).
2. Populate `B2_APPLICATION_KEY_ID`, `B2_APPLICATION_KEY`, and single-line `FIREBASE_SERVICE_ACCOUNT_JSON` locally in `.dev.vars.staging`.

---

## 7. Verification, Staging Deployment & Integration Testing Sequence

### Step A — Pre-Deploy Dry Runs & Offline Checks
```bash
npm --prefix cadux-media-worker run typecheck
npm --prefix cadux-media-worker test
npm --prefix cadux-media-worker run test:rules:staging
npm --prefix cadux-media-worker run deploy:dev:dry-run
npm --prefix cadux-media-worker run deploy:dry-run
npm --prefix cadux-media-worker run deploy:prod:dry-run
npm --prefix cloudflare-worker run typecheck && npm --prefix cloudflare-worker test
```

### Step B — Deploy Staging Worker (ONLY after Secrets & Approval)
```bash
cd cadux-media-worker
npx wrangler deploy --env staging
```
Confirm health:
```bash
curl -sS https://cadux-media-worker-staging.<your-subdomain>.workers.dev/health
# Expected: {"status":"ok","service":"cadux-media-worker"}
```

### Step C — Run Live Staging Integration Tests
1. Copy `cadux-media-worker/.env.staging.example` to git-ignored `.env.staging.local` and export its variables (`set -a; source cadux-media-worker/.env.staging.local; set +a`).
2. Run:
```bash
npm --prefix cadux-media-worker run test:staging
```
*(Set `CADUX_STAGING_ENABLE_CRON_MAINTENANCE_TESTS=true` during dedicated maintenance test runs.)*

---

## 8. Cleanup & Rollback Procedures

### Test Data Cleanup
- `tests/media-staging.integration.test.ts` scopes all test entities under `stg_*` IDs and cleans up created Firestore documents, Backblaze B2 object versions, and incomplete multipart uploads in `afterAll()`.
- Manual check for lingering staging test uploads in `cadux-media-staging`:
  ```bash
  aws s3api list-object-versions --bucket cadux-media-staging --prefix tmp/stg_ --endpoint-url https://s3.us-east-005.backblazeb2.com
  aws s3api list-multipart-uploads --bucket cadux-media-staging --prefix tmp/stg_ --endpoint-url https://s3.us-east-005.backblazeb2.com
  ```

### Staging Rollback & Emergency Disable
1. **Worker code rollback:** `cd cadux-media-worker && npx wrangler rollback --env staging`
2. **Disable Cron / isolate staging Worker:** Deploy with `"triggers": { "crons": [] }` or `npx wrangler delete --env staging`.
3. **Revoke compromised credentials immediately:** Deactivate/delete the staging Application Key in Backblaze B2 (`cadux-media-staging`) and disable the Service Account key in GCP IAM (`cadux-staging`).
4. **Firestore Rules rollback:** Restore the prior rules release in Firebase Console (`cadux-staging` -> Firestore -> Rules -> Version history).

---

## 9. Remaining Limitations & Security Boundaries Before Production

1. **Client E2EE Not Yet Implemented:** Web (`IndexedDB`, WebCrypto upload/download queue) and Android (`WorkManager`, SQLite, app-private storage) clients have not yet been integrated.
2. **Key Verification / TOFU Risk:** Self-signed `cadux-device-cert-v1` certificates prove key possession and bind `uid`, `targetHandle`, `identityKeyFingerprint`, `publicKeySpkiB64`, and `keyVersion`, but do not replace peer trust. Account-token compromise allows enrolling a new `deviceId` until clients enforce fingerprint pinning, key-change alerts, and safety-number verification UI.
3. **Global Rate Limiting:** `src/rateLimit.ts` is per-isolate memory; configure Cloudflare WAF Rate Limiting rules at the edge before production traffic.
4. **Unverified Live B2 / Firestore Latency & IAM:** Live staging execution (`npm run test:staging`) is still required once you provision the staging bucket, finish configuring Auth/Firestore/Service Account on `cadux-staging`, and enter Wrangler secrets.
