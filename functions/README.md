# Trusted account-deletion function

`deleteCaduxAccount` accepts only the authenticated UID from the callable context. It requires a fresh Google reauthentication (five-minute `auth_time` window) and explicit confirmation. It first marks the profile `pendingDeletion` and creates a backend-only job; Firestore Rules use these records to deny protected operations. For each conversation, it replaces historical message sender UIDs with the fixed `deleted-account` sentinel before removing active membership, increments a non-identifying deleted-participant count, updates group ownership if needed, and writes one deterministic system notice. It then deletes the username reservation, public profile, private age record, settings, and policy acceptance records.

`finalizeCaduxAccountDeletion` watches the job state and retries the final Auth deletion when the callable reaches `readyToDeleteAuth`. The callable also attempts finalization directly and returns success only after the job is marked complete. If interrupted before Auth deletion, `getCaduxAccountDeletionStatus` lets the still-authenticated owner discover the pending job and explicitly reauthenticate/resume it. The workflow is idempotent and resumable: historical sender references are anonymized before membership removal, so a retry can find any conversation not yet processed. The backend job is client-inaccessible, contains no email, and currently retains the Firebase UID; review and configure a retention period before production use. Cloud Storage is not integrated; there are no stored attachments to remove. Backup deletion/retention remains governed by Firebase project settings and must be reviewed separately.

## Local emulator

```sh
npm --prefix functions install
npm --prefix functions run build
firebase emulators:start --project demo-cadux-22a5d --only auth,firestore,functions
```

The emulator integration check is `npm --prefix functions run test:emulator` while those emulators are running. It creates only synthetic local accounts and data.

## Project setup still required

Cloud Functions are not deployed or enabled. Firestore Rules are deployed separately to `cadux-22a5d`; this does not activate account deletion because the callable and trigger remain source-only. Deploying Functions requires project service setup and an explicit release decision. Review the final deletion and retention policy, configure App Check before enforcing it on the callable, then deploy and verify the callable and trigger. Set `VITE_ACCOUNT_DELETION_ENABLED=true` only in builds whose target has both functions deployed. No Admin credentials belong in the web client. No production user data was changed.
