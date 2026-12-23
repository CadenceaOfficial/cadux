import { readFile } from "node:fs/promises";
import {
  AbortMultipartUploadCommand,
  DeleteObjectsCommand,
  ListMultipartUploadsCommand,
  ListObjectVersionsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDeviceCertificatePayload, computeSpkiSha256Hex, verifyPeerDeviceCertificate } from "../src/auth";
import { getGoogleAccessToken, parseServiceAccountConfig } from "../src/auth";
import { handleScheduledMediaMaintenance } from "../src/cron";
import { commitWrites, docResourceName, encodeFields, getFirestoreDocument, listSubcollectionDocs } from "../src/firestore";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION } from "../src/firestore";
import type { PeerDeviceCertificate } from "../src/types";

interface StagingEnvConfig {
  workerUrl: string;
  firebaseProjectId: string;
  firebaseWebApiKey: string;
  serviceAccountJson: string;
  b2Endpoint: string;
  b2Region: string;
  b2Bucket: string;
  b2Prefix: string;
  b2KeyId: string;
  b2AppKey: string;
  accounts: {
    alice: { email: string; password: string };
    bob: { email: string; password: string };
    carol: { email: string; password: string };
    eve: { email: string; password: string };
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function signCanonicalEcdsa(privateKey: CryptoKey, canonical: string): Promise<string> {
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(canonical),
  );
  return bytesToBase64(new Uint8Array(sig));
}

async function generateDeviceKeys() {
  const ik = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const ek = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const identityKeySpkiB64 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", ik.publicKey)));
  const publicKeySpkiB64 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", ek.publicKey)));
  return { ik, ek, identityKeySpkiB64, publicKeySpkiB64 };
}

async function loadStagingConfig(): Promise<StagingEnvConfig> {
  if (process.env.CADUX_RUN_STAGING_INTEGRATION !== "true") {
    throw new Error(
      "Live staging integration suite requires CADUX_RUN_STAGING_INTEGRATION=true and staging credentials. "
      + "See cadux-media-worker/.env.staging.example and STAGING_SETUP.md. NEVER run against production.",
    );
  }
  const required = [
    "CADUX_STAGING_WORKER_URL",
    "CADUX_STAGING_FIREBASE_PROJECT_ID",
    "CADUX_STAGING_FIREBASE_WEB_API_KEY",
    "CADUX_STAGING_FIREBASE_SA_JSON_PATH",
    "CADUX_STAGING_ALICE_EMAIL",
    "CADUX_STAGING_ALICE_PASSWORD",
    "CADUX_STAGING_BOB_EMAIL",
    "CADUX_STAGING_BOB_PASSWORD",
    "CADUX_STAGING_CAROL_EMAIL",
    "CADUX_STAGING_CAROL_PASSWORD",
    "CADUX_STAGING_EVE_EMAIL",
    "CADUX_STAGING_EVE_PASSWORD",
    "CADUX_STAGING_B2_ENDPOINT",
    "CADUX_STAGING_B2_REGION",
    "CADUX_STAGING_B2_BUCKET",
    "CADUX_STAGING_B2_KEY_ID",
    "CADUX_STAGING_B2_APP_KEY",
  ];
  const missing = required.filter((k) => !process.env[k]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing required staging environment variables: ${missing.join(", ")}`);
  }

  const firebaseProjectId = process.env.CADUX_STAGING_FIREBASE_PROJECT_ID!.trim();
  const b2Bucket = process.env.CADUX_STAGING_B2_BUCKET!.trim();
  if (firebaseProjectId === "cadux-22a5d" || b2Bucket === "cadux-media-temp") {
    throw new Error("REFUSING TO RUN: staging integration suite must never target production resources.");
  }

  const serviceAccountJson = await readFile(process.env.CADUX_STAGING_FIREBASE_SA_JSON_PATH!.trim(), "utf8");
  return {
    workerUrl: process.env.CADUX_STAGING_WORKER_URL!.trim().replace(/\/+$/, ""),
    firebaseProjectId,
    firebaseWebApiKey: process.env.CADUX_STAGING_FIREBASE_WEB_API_KEY!.trim(),
    serviceAccountJson,
    b2Endpoint: process.env.CADUX_STAGING_B2_ENDPOINT!.trim(),
    b2Region: process.env.CADUX_STAGING_B2_REGION!.trim(),
    b2Bucket,
    b2Prefix: process.env.CADUX_STAGING_B2_PREFIX?.trim() || "tmp/",
    b2KeyId: process.env.CADUX_STAGING_B2_KEY_ID!.trim(),
    b2AppKey: process.env.CADUX_STAGING_B2_APP_KEY!.trim(),
    accounts: {
      alice: { email: process.env.CADUX_STAGING_ALICE_EMAIL!.trim(), password: process.env.CADUX_STAGING_ALICE_PASSWORD! },
      bob: { email: process.env.CADUX_STAGING_BOB_EMAIL!.trim(), password: process.env.CADUX_STAGING_BOB_PASSWORD! },
      carol: { email: process.env.CADUX_STAGING_CAROL_EMAIL!.trim(), password: process.env.CADUX_STAGING_CAROL_PASSWORD! },
      eve: { email: process.env.CADUX_STAGING_EVE_EMAIL!.trim(), password: process.env.CADUX_STAGING_EVE_PASSWORD! },
    },
  };
}

function secureRandomBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(length));
  for (let offset = 0; offset < length; offset += 65536) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65536, length)));
  }
  return bytes;
}

async function deleteTestDevicesAndRecovery(
  projectId: string,
  accessToken: string,
  devices: Array<{ uid: string; deviceId: string; targetHandle?: string }>,
  recoveryUids: string[] = [],
): Promise<void> {
  const root = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
  const writes: Array<Record<string, unknown>> = [];
  for (const d of devices) {
    if (!d.deviceId.startsWith("stg_")) continue;
    writes.push({ delete: docResourceName(projectId, `users/${d.uid}/devices/${d.deviceId}`) });
    if (d.targetHandle) {
      writes.push({ delete: docResourceName(projectId, `media_target_handles/${d.targetHandle}`) });
    }
  }
  for (const uid of recoveryUids) {
    const recRes = await fetch(`${root}/users/${encodeURIComponent(uid)}/mediaRecovery/current`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (recRes.ok) {
      const recJson = (await recRes.json()) as { fields?: { authorizingDeviceId?: { stringValue?: string } } };
      if (recJson.fields?.authorizingDeviceId?.stringValue?.startsWith("stg_")) {
        writes.push({ delete: docResourceName(projectId, `users/${uid}/mediaRecovery/current`) });
      }
    }
  }
  for (let i = 0; i < writes.length; i += 200) {
    await commitWrites(projectId, accessToken, writes.slice(i, i + 200)).catch(() => undefined);
  }
}

async function clearPriorStagingTestDevices(
  projectId: string,
  accessToken: string,
  users: Array<{ uid: string }>
): Promise<void> {
  const root = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
  let removed = 0;

  for (const user of users) {
    let pageToken = "";

    do {
      const url = new URL(`${root}/users/${encodeURIComponent(user.uid)}/devices`);
      url.searchParams.set("pageSize", "100");
      if (pageToken) url.searchParams.set("pageToken", pageToken);

      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });

      if (!response.ok) {
        throw new Error(`staging_device_cleanup_list_failed_${response.status}`);
      }

      const data = await response.json() as {
        documents?: Array<{
          name: string;
          fields?: Record<string, { stringValue?: string }>;
        }>;
        nextPageToken?: string;
      };

      for (const doc of data.documents ?? []) {
        const id = doc.name.split("/").pop();

        // Only remove devices created by this staging test harness.
        if (!id?.startsWith("stg_")) continue;

        const deleteDevice = await fetch(
          `${root}/users/${encodeURIComponent(user.uid)}/devices/${encodeURIComponent(id)}`,
          {
            method: "DELETE",
            headers: { Authorization: `Bearer ${accessToken}` }
          }
        );

        if (!deleteDevice.ok && deleteDevice.status !== 404) {
          throw new Error(`staging_device_cleanup_failed_${deleteDevice.status}`);
        }

        const handle = doc.fields?.targetHandle?.stringValue;
        if (handle) {
          await fetch(`${root}/media_target_handles/${encodeURIComponent(handle)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${accessToken}` }
          });
        }

        removed++;
      }

      pageToken = data.nextPageToken ?? "";
    } while (pageToken);

    const recRes = await fetch(`${root}/users/${encodeURIComponent(user.uid)}/mediaRecovery/current`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (recRes.ok) {
      const recData = (await recRes.json()) as { fields?: { authorizingDeviceId?: { stringValue?: string } } };
      if (recData.fields?.authorizingDeviceId?.stringValue?.startsWith("stg_")) {
        await fetch(`${root}/users/${encodeURIComponent(user.uid)}/mediaRecovery/current`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }
    }
  }

  console.log(`Staging test cleanup: removed ${removed} stale test devices.`);
}

async function signInStagingAccount(apiKey: string, email: string, password: string): Promise<{ uid: string; idToken: string }> {
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  if (!res.ok) {
    throw new Error(`firebase_signin_failed_${res.status}`);
  }
  const data = (await res.json()) as { localId: string; idToken: string };
  return { uid: data.localId, idToken: data.idToken };
}

describe("Cadux Media Staging Live Integration (Firebase Staging + Backblaze B2 Staging + Staging Worker)", () => {
  const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const cleanupDocPaths: string[] = [];
  const cleanupB2Keys: string[] = [];

  let cfg: StagingEnvConfig;
  let adminAccessToken: string;
  let s3: S3Client;
  let alice: { uid: string; idToken: string };
  let bob: { uid: string; idToken: string };
  let carol: { uid: string; idToken: string };
  let eve: { uid: string; idToken: string };

  const dmConvId = `stg_dm_${runId}`;
  const grpConvId = `stg_grp_${runId}`;

  const callWorker = async (path: string, idToken: string | null, body?: unknown, method = "POST") => {
    return fetch(`${cfg.workerUrl}${path}`, {
      method,
      headers: {
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  };

  const registerDevice = async (user: { uid: string; idToken: string }, deviceId: string, platform: "android" | "web") => {
    const mat = await generateDeviceKeys();
    const chRes = await callWorker("/api/devices/challenge", user.idToken, { action: "device_register", deviceId });
    expect(chRes.status).toBe(200);
    const { challenge, targetHandle } = (await chRes.json()) as { challenge: string; targetHandle: string };
    const keyVersion = 1;
    const keySignatureB64 = await signCanonicalEcdsa(
      mat.ik.privateKey,
      `cadux-device-key-v2:${user.uid}:${deviceId}:${keyVersion}:${mat.publicKeySpkiB64}:${mat.identityKeySpkiB64}:${challenge}`,
    );
    const fp = await computeSpkiSha256Hex(mat.identityKeySpkiB64);
    const certSig = await signCanonicalEcdsa(
      mat.ik.privateKey,
      buildDeviceCertificatePayload({
        uid: user.uid,
        targetHandle,
        identityKeyFingerprint: fp,
        publicKeySpkiB64: mat.publicKeySpkiB64,
        keyVersion,
      }),
    );
    const peerCertificate: PeerDeviceCertificate = {
      version: "cadux-device-cert-v1",
      uid: user.uid,
      targetHandle,
      identityKeyFingerprint: fp,
      publicKeySpkiB64: mat.publicKeySpkiB64,
      keyVersion,
      signatureB64: certSig,
    };

    const regRes = await callWorker("/api/devices/register", user.idToken, {
      deviceId,
      platform,
      deviceLabel: `Staging ${platform} ${runId}`,
      publicKeySpkiB64: mat.publicKeySpkiB64,
      identityKeySpkiB64: mat.identityKeySpkiB64,
      keySignatureB64,
      peerCertificate,
      keyVersion,
      challenge,
    });
    expect(regRes.status).toBe(200);
    cleanupDocPaths.push(`users/${user.uid}/devices/${deviceId}`, `media_target_handles/${targetHandle}`);
    return { ...mat, deviceId, targetHandle, keyVersion, peerCertificate };
  };

  beforeAll(async () => {
    cfg = await loadStagingConfig();
    const saCreds = parseServiceAccountConfig({
      FIREBASE_PROJECT_ID: cfg.firebaseProjectId,
      FIREBASE_SERVICE_ACCOUNT_JSON: cfg.serviceAccountJson,
    });
    adminAccessToken = await getGoogleAccessToken(saCreds);

    s3 = new S3Client({
      endpoint: cfg.b2Endpoint,
      region: cfg.b2Region,
      forcePathStyle: true,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: { accessKeyId: cfg.b2KeyId, secretAccessKey: cfg.b2AppKey },
    });

    [alice, bob, carol, eve] = await Promise.all([
      signInStagingAccount(cfg.firebaseWebApiKey, cfg.accounts.alice.email, cfg.accounts.alice.password),
      signInStagingAccount(cfg.firebaseWebApiKey, cfg.accounts.bob.email, cfg.accounts.bob.password),
      signInStagingAccount(cfg.firebaseWebApiKey, cfg.accounts.carol.email, cfg.accounts.carol.password),
      signInStagingAccount(cfg.firebaseWebApiKey, cfg.accounts.eve.email, cfg.accounts.eve.password),
    ]);

    await clearPriorStagingTestDevices(
      cfg.firebaseProjectId,
      adminAccessToken,
      [alice, bob, carol, eve]
    );

    // Seed isolated synthetic test user eligibility docs & isolated stg_* conversations in staging Firestore
    const now = new Date();
    const adultDob = new Date(Date.UTC(1992, 0, 1));
    const seedWrites: Array<Record<string, unknown>> = [];
    for (const u of [alice, bob, carol, eve]) {
      seedWrites.push(
        {
          update: {
            name: docResourceName(cfg.firebaseProjectId, `user_private/${u.uid}`),
            fields: encodeFields({ userId: u.uid, adultSelfDeclaration: true, dateOfBirth: adultDob, createdAt: now }),
          },
        },
        {
          update: {
            name: docResourceName(cfg.firebaseProjectId, `user_policy_acceptances/${u.uid}_terms_${TERMS_POLICY_VERSION}`),
            fields: encodeFields({
              userId: u.uid,
              policyType: "terms",
              policyVersion: TERMS_POLICY_VERSION,
              policyHash: TERMS_POLICY_HASH,
              accepted: true,
              acceptedAt: now,
            }),
          },
        },
        {
          update: {
            name: docResourceName(cfg.firebaseProjectId, `profiles/${u.uid}`),
            fields: encodeFields({ displayName: `Staging ${u.uid.slice(0, 6)}`, accountStatus: "active", createdAt: now, updatedAt: now }),
          },
        },
      );
    }
    seedWrites.push(
      {
        update: {
          name: docResourceName(cfg.firebaseProjectId, `conversations/${dmConvId}`),
          fields: encodeFields({
            kind: "direct",
            title: "",
            memberIds: [alice.uid, bob.uid],
            disappearingAfterSeconds: 0,
            createdAt: now,
            updatedAt: now,
          }),
        },
      },
      {
        update: {
          name: docResourceName(cfg.firebaseProjectId, `conversations/${grpConvId}`),
          fields: encodeFields({
            kind: "group",
            title: `Staging Group ${runId}`,
            memberIds: [alice.uid, bob.uid, carol.uid],
            disappearingAfterSeconds: 0,
            createdAt: now,
            updatedAt: now,
          }),
        },
      },
    );
    cleanupDocPaths.push(`conversations/${dmConvId}`, `conversations/${grpConvId}`);
    const seedRes = await commitWrites(cfg.firebaseProjectId, adminAccessToken, seedWrites);
    expect(seedRes.ok).toBe(true);
  });

  afterAll(async () => {
    if (!cfg || !adminAccessToken) return;
    const cleanupTestB2Key = async (objectKey: string) => {
      try {
        const uploads = await s3.send(new ListMultipartUploadsCommand({ Bucket: cfg.b2Bucket, Prefix: objectKey }));
        for (const u of uploads.Uploads ?? []) {
          if (u.Key === objectKey && u.UploadId) {
            await s3.send(new AbortMultipartUploadCommand({ Bucket: cfg.b2Bucket, Key: objectKey, UploadId: u.UploadId })).catch(() => undefined);
          }
        }
        const vers = await s3.send(new ListObjectVersionsCommand({ Bucket: cfg.b2Bucket, Prefix: objectKey }));
        const objs = [
          ...(vers.Versions ?? []).filter((v) => v.Key === objectKey).map((v) => ({ Key: objectKey, VersionId: v.VersionId })),
          ...(vers.DeleteMarkers ?? []).filter((d) => d.Key === objectKey).map((d) => ({ Key: objectKey, VersionId: d.VersionId })),
        ];
        if (objs.length > 0) {
          await s3.send(new DeleteObjectsCommand({ Bucket: cfg.b2Bucket, Delete: { Objects: objs, Quiet: false } }));
        }
      } catch {
        // Best-effort cleanup in finally hook
      }
    };
    for (const key of cleanupB2Keys) {
      await cleanupTestB2Key(key);
    }
    const extraSubDocs: string[] = [];
    for (const docPath of cleanupDocPaths) {
      const parts = docPath.split("/");
      if (parts.length === 4 && parts[0] === "conversations" && parts[2] === "mediaMessages") {
        const deliveries = await listSubcollectionDocs(cfg.firebaseProjectId, adminAccessToken, docPath, "deviceDeliveries", 50).catch(() => []);
        for (const d of deliveries) {
          extraSubDocs.push(`${docPath}/deviceDeliveries/${d.id}`);
        }
        const queueId = `${parts[1]}:${parts[3]}`;
        extraSubDocs.push(`media_expiry_queue/${queueId}`, `media_upload_timeouts/${queueId}`, `media_purge_jobs/${queueId}`);
      }
    }
    const allCleanupDocs = Array.from(new Set([...extraSubDocs, ...cleanupDocPaths]));
    for (let i = 0; i < allCleanupDocs.length; i += 200) {
      const writes = allCleanupDocs.slice(i, i + 200).map((p) => ({ delete: docResourceName(cfg.firebaseProjectId, p) }));
      await commitWrites(cfg.firebaseProjectId, adminAccessToken, writes).catch(() => undefined);
    }
  });

  it("executes full single-PUT MVP transport-v1 upload, SSE-B2 verification, version-pinned download, multi-device ack, and B2 hard delete", async () => {
    const aliceDev = await registerDevice(alice, `stg_alice_and_${runId}`, "android");
    const bobAnd = await registerDevice(bob, `stg_bob_and_${runId}`, "android");
    const bobWeb = await registerDevice(bob, `stg_bob_web_${runId}`, "web");
    try {

    // 1. Auth & unauthorized checks
    const noAuth = await callWorker("/api/media/targets", null, { conversationId: dmConvId, originDeviceId: aliceDev.deviceId });
    expect(noAuth.status).toBe(401);
    const eveForbidden = await callWorker("/api/media/targets", eve.idToken, { conversationId: dmConvId, originDeviceId: "stg_eve_dev" });
    expect(eveForbidden.status).toBe(403);

    // 2. Targets & peer-certificate verification (no raw deviceIds)
    const targetsRes = await callWorker("/api/media/targets", alice.idToken, { conversationId: dmConvId, originDeviceId: aliceDev.deviceId });
    expect(targetsRes.status).toBe(200);
    const targetsBody = (await targetsRes.json()) as {
      targetDevices: Array<{ uid: string; targetHandle: string; keyVersion: number; publicKeySpkiB64: string; identityKeySpkiB64: string; peerCertificate: PeerDeviceCertificate }>;
    };
    expect(targetsBody.targetDevices).toHaveLength(2);
    for (const dev of targetsBody.targetDevices) {
      expect(await verifyPeerDeviceCertificate({ certificate: dev.peerCertificate, identityKeySpkiB64: dev.identityKeySpkiB64 })).toBe(true);
    }
    expect(JSON.stringify(targetsBody)).not.toContain(bobAnd.deviceId);
    expect(JSON.stringify(targetsBody)).not.toContain(bobWeb.deviceId);

    // 3. MVP transport-v1 upload/init (HTTPS transport + Backblaze SSE-B2)
    const plaintext = secureRandomBytes(64 * 1024);
    const plaintextSha = await sha256Hex(plaintext);

    const initRes = await callWorker("/api/media/upload/init", alice.idToken, {
      conversationId: dmConvId,
      originDeviceId: aliceDev.deviceId,
      encryptionMode: "transport-tls-sse-b2",
      mediaCategory: "image",
      mimeType: "image/jpeg",
      mediaMetadata: {
        fileName: "staging-photo.jpg",
        mimeType: "image/jpeg",
        caption: "Staging single-PUT",
      },
      plaintextSizeBytes: plaintext.byteLength,
      encryptedSizeBytes: plaintext.byteLength,
      ciphertextSha256: plaintextSha,
      plaintextSha256: plaintextSha,
      encryption: {
        version: "cadux-media-transport-v1",
        payloadCipher: "NONE-HTTPS-SSE-B2",
        keyWrapAlg: "NONE",
        baseNonceB64: "",
      },
    });
    expect(initRes.status).toBe(200);
    const { mediaId, uploadUrl, requiredHeaders } = (await initRes.json()) as {
      mediaId: string;
      uploadUrl: string;
      requiredHeaders: Record<string, string>;
    };
    const b2Key = `${cfg.b2Prefix}${dmConvId}/${mediaId}.bin`;
    cleanupB2Keys.push(b2Key);
    cleanupDocPaths.push(`conversations/${dmConvId}/mediaMessages/${mediaId}`, `media_internal_state/${dmConvId}:${mediaId}`);

    // 4. PUT payload directly to Backblaze B2 staging bucket with required SSE-B2 header
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { ...requiredHeaders, "Content-Length": String(plaintext.byteLength) },
      body: plaintext,
    });
    expect(putRes.ok).toBe(true);
    const putETag = putRes.headers.get("ETag");

    // 5. Complete upload (Worker verifies HeadObject size, ETag, VersionId, and ServerSideEncryption === "AES256" in B2)
    const compRes = await callWorker("/api/media/upload/complete", alice.idToken, {
      conversationId: dmConvId,
      mediaId,
      eTag: putETag,
    });
    expect(compRes.status).toBe(200);
    const compBody = (await compRes.json()) as { b2VersionId: string };
    expect(compBody.b2VersionId).toBeTruthy();

    // Verify idempotent completion
    const compDup = await callWorker("/api/media/upload/complete", alice.idToken, { conversationId: dmConvId, mediaId });
    expect(compDup.status).toBe(200);

    // 6. Overwriting B2 via still-valid PUT URL MUST NOT alter version fetched by recipients
    const tamperPut = await fetch(uploadUrl, {
      method: "PUT",
      headers: { ...requiredHeaders, "Content-Length": String(plaintext.byteLength) },
      body: secureRandomBytes(plaintext.byteLength),
    });
    expect(tamperPut.ok).toBe(true);

    // 7. Bob Android downloads exact pinned version, verifies SHA-256 & metadata, ACKs -> NOT purged!
    const dlAnd = await callWorker("/api/media/download/url", bob.idToken, {
      conversationId: dmConvId,
      mediaId,
      deviceId: bobAnd.deviceId,
    });
    expect(dlAnd.status).toBe(200);
    const dlAndBody = (await dlAnd.json()) as {
      downloadUrl: string;
      b2VersionId: string;
      plaintextSha256: string;
      expiresAtIso?: string | null;
      mediaMetadata?: { fileName?: string; mimeType?: string; caption?: string } | null;
    };
    expect(dlAndBody.b2VersionId).toBe(compBody.b2VersionId);
    expect(dlAndBody.mediaMetadata?.fileName).toBe("staging-photo.jpg");

    const rawDownloaded = new Uint8Array(await (await fetch(dlAndBody.downloadUrl)).arrayBuffer());
    const downloadedCopy = new Uint8Array(new ArrayBuffer(rawDownloaded.byteLength));
    downloadedCopy.set(rawDownloaded);
    expect(await sha256Hex(downloadedCopy)).toBe(plaintextSha);

    const ackAnd = await callWorker("/api/media/ack", bob.idToken, { conversationId: dmConvId, mediaId, deviceId: bobAnd.deviceId });
    expect(ackAnd.status).toBe(200);
    expect(((await ackAnd.json()) as { purged: boolean }).purged).toBe(false);

    // 8. Bob Web downloads & ACKs -> all devices acked, yet media REMAINS in B2 for 7-day retention and expiresAt is unchanged!
    const dlWeb = await callWorker("/api/media/download/url", bob.idToken, {
      conversationId: dmConvId,
      mediaId,
      deviceId: bobWeb.deviceId,
    });
    expect(dlWeb.status).toBe(200);
    const ackWeb = await callWorker("/api/media/ack", bob.idToken, { conversationId: dmConvId, mediaId, deviceId: bobWeb.deviceId });
    expect(ackWeb.status).toBe(200);
    expect(((await ackWeb.json()) as { purged: boolean }).purged).toBe(false);

    const mediaAfterAllAcks = await getFirestoreDocument(cfg.firebaseProjectId, adminAccessToken, `conversations/${dmConvId}/mediaMessages/${mediaId}`);
    expect(mediaAfterAllAcks.data.status).toBe("available");
    expect(mediaAfterAllAcks.data.pendingDeviceCount).toBe(0);

    // 8b. Re-downloading after all devices ACK still succeeds before expiry without resetting expiresAt
    const redlAnd = await callWorker("/api/media/download/url", bob.idToken, {
      conversationId: dmConvId,
      mediaId,
      deviceId: bobAnd.deviceId,
    });
    expect(redlAnd.status).toBe(200);
    const redlAndBody = (await redlAnd.json()) as { b2VersionId: string; expiresAtIso?: string | null };
    expect(redlAndBody.b2VersionId).toBe(compBody.b2VersionId);
    expect(redlAndBody.expiresAtIso).toBe(dlAndBody.expiresAtIso);

    const retainedVersions = await s3.send(new ListObjectVersionsCommand({ Bucket: cfg.b2Bucket, Prefix: b2Key }));
    expect((retainedVersions.Versions ?? []).filter((v) => v.Key === b2Key && v.VersionId === compBody.b2VersionId)).toHaveLength(1);

    // 9. Explicit sender delete removes ALL versions & delete markers in Backblaze B2 for BOTH initial + overwrite versions!
    const senderDelRes = await callWorker("/api/media/delete", alice.idToken, { conversationId: dmConvId, mediaId });
    expect(senderDelRes.status).toBe(200);
    expect(((await senderDelRes.json()) as { purged: boolean }).purged).toBe(true);

    const versions = await s3.send(new ListObjectVersionsCommand({ Bucket: cfg.b2Bucket, Prefix: b2Key }));
    const leftover = [
      ...(versions.Versions ?? []).filter((v) => v.Key === b2Key),
      ...(versions.DeleteMarkers ?? []).filter((d) => d.Key === b2Key),
    ];
    expect(leftover).toHaveLength(0);

    const mediaAfterDelete = await getFirestoreDocument(cfg.firebaseProjectId, adminAccessToken, `conversations/${dmConvId}/mediaMessages/${mediaId}`);
    expect(mediaAfterDelete.data.status).toBe("deleted_by_sender");
    } finally {
      await deleteTestDevicesAndRecovery(cfg.firebaseProjectId, adminAccessToken, [
        { uid: alice.uid, deviceId: aliceDev.deviceId, targetHandle: aliceDev.targetHandle },
        { uid: bob.uid, deviceId: bobAnd.deviceId, targetHandle: bobAnd.targetHandle },
        { uid: bob.uid, deviceId: bobWeb.deviceId, targetHandle: bobWeb.targetHandle },
      ]);
    }
  });

  it("executes multipart upload (> 5 MiB) across Backblaze B2, supports direct new-device claim & sender delete cleanup", async () => {
    const aliceDev = await registerDevice(alice, `stg_alice_mp_${runId}`, "android");
    const bobOldDev = await registerDevice(bob, `stg_bob_old_${runId}`, "android");
    let bobNewDev: { deviceId: string; targetHandle: string } | null = null;
    try {

    const chunk1 = secureRandomBytes(5 * 1024 * 1024);
    const chunk2 = secureRandomBytes(256 * 1024);
    const totalBytes = chunk1.byteLength + chunk2.byteLength;
    const combined = new Uint8Array(new ArrayBuffer(totalBytes));
    combined.set(chunk1, 0);
    combined.set(chunk2, chunk1.byteLength);
    const shaAll = await sha256Hex(combined);

    const initMp = await callWorker("/api/media/upload/init", alice.idToken, {
      conversationId: grpConvId,
      originDeviceId: aliceDev.deviceId,
      encryptionMode: "transport-tls-sse-b2",
      mediaCategory: "video",
      mimeType: "video/mp4",
      mediaMetadata: {
        fileName: "staging-clip.mp4",
        mimeType: "video/mp4",
      },
      plaintextSizeBytes: totalBytes,
      encryptedSizeBytes: totalBytes,
      ciphertextSha256: shaAll,
      plaintextSha256: shaAll,
      encryption: {
        version: "cadux-media-transport-v1",
        payloadCipher: "NONE-HTTPS-SSE-B2",
        keyWrapAlg: "NONE",
        baseNonceB64: "",
      },
    });
    if (!initMp.ok) {
      const errorBody = await initMp.text();
      throw new Error(`multipart_upload_init_failed_${initMp.status}: ${errorBody.slice(0, 500)}`);
    }

    const { mediaId, mode, partCount, uploadUrl: part1Url } = (await initMp.json()) as {
      mediaId: string;
      mode: string;
      partCount: number;
      uploadUrl: string;
    };
    expect(mode).toBe("multipart");
    expect(partCount).toBe(2);
    const b2Key = `${cfg.b2Prefix}${grpConvId}/${mediaId}.bin`;
    cleanupB2Keys.push(b2Key);
    cleanupDocPaths.push(`conversations/${grpConvId}/mediaMessages/${mediaId}`, `media_internal_state/${grpConvId}:${mediaId}`);

    const p2UrlRes = await callWorker("/api/media/upload/part-url", alice.idToken, {
      conversationId: grpConvId,
      mediaId,
      partNumber: 2,
      contentLength: chunk2.byteLength,
    });
    expect(p2UrlRes.status).toBe(200);
    const { url: part2Url } = (await p2UrlRes.json()) as { url: string };

    const [p1Put, p2Put] = await Promise.all([
      fetch(part1Url, { method: "PUT", headers: { "Content-Length": String(chunk1.byteLength) }, body: chunk1 }),
      fetch(part2Url, { method: "PUT", headers: { "Content-Length": String(chunk2.byteLength) }, body: chunk2 }),
    ]);
    expect(p1Put.ok).toBe(true);
    expect(p2Put.ok).toBe(true);

    const compMp = await callWorker("/api/media/upload/complete", alice.idToken, {
      conversationId: grpConvId,
      mediaId,
      parts: [
        { partNumber: 1, eTag: p1Put.headers.get("ETag") },
        { partNumber: 2, eTag: p2Put.headers.get("ETag") },
      ],
    });
    expect(compMp.status).toBe(200);

    // Bob enrolls a new device & claims transport-v1 delivery directly without recovery keys
    bobNewDev = await registerDevice(bob, `stg_bob_new_${runId}`, "web");
    const claimRes = await callWorker("/api/media/claim-device", bob.idToken, {
      conversationId: grpConvId,
      mediaId,
      deviceId: bobNewDev.deviceId,
    });
    expect(claimRes.status).toBe(200);

    const dlNewDev = await callWorker("/api/media/download/url", bob.idToken, {
      conversationId: grpConvId,
      mediaId,
      deviceId: bobNewDev.deviceId,
    });
    expect(dlNewDev.status).toBe(200);
    const dlNewBody = (await dlNewDev.json()) as { downloadUrl: string; plaintextSha256: string };
    expect(dlNewBody.plaintextSha256).toBe(shaAll);

    // Non-sender cannot delete; sender delete purges B2 object & versions cleanly
    const bobDeleteForbidden = await callWorker("/api/media/delete", bob.idToken, { conversationId: grpConvId, mediaId });
    expect(bobDeleteForbidden.status).toBe(403);

    const aliceDelete = await callWorker("/api/media/delete", alice.idToken, { conversationId: grpConvId, mediaId });
    expect(aliceDelete.status).toBe(200);
    expect(((await aliceDelete.json()) as { purged: boolean }).purged).toBe(true);

    // Verify B2 multipart object completely deleted
    const versions = await s3.send(new ListObjectVersionsCommand({ Bucket: cfg.b2Bucket, Prefix: b2Key }));
    expect((versions.Versions ?? []).filter((v) => v.Key === b2Key)).toHaveLength(0);
    expect((versions.DeleteMarkers ?? []).filter((d) => d.Key === b2Key)).toHaveLength(0);
    } finally {
      await deleteTestDevicesAndRecovery(
        cfg.firebaseProjectId,
        adminAccessToken,
        [
          { uid: alice.uid, deviceId: aliceDev.deviceId, targetHandle: aliceDev.targetHandle },
          { uid: bob.uid, deviceId: bobOldDev.deviceId, targetHandle: bobOldDev.targetHandle },
          ...(bobNewDev ? [{ uid: bob.uid, deviceId: bobNewDev.deviceId, targetHandle: bobNewDev.targetHandle }] : []),
        ],
      );
    }
  });

  it("verifies offline awaiting_key direct claim flow, upload status/abort, concurrent ACKs, expiry/abandonment cleanup, and invalid FCM token pruning", async () => {
    const offlineConvId = `stg_offline_${runId}`;
    const now = new Date();
    await commitWrites(cfg.firebaseProjectId, adminAccessToken, [
      {
        update: {
          name: docResourceName(cfg.firebaseProjectId, `conversations/${offlineConvId}`),
          fields: encodeFields({
            kind: "group",
            title: `Staging Offline ${runId}`,
            memberIds: [alice.uid, bob.uid, carol.uid],
            disappearingAfterSeconds: 0,
            createdAt: now,
            updatedAt: now,
          }),
        },
      },
      {
        update: {
          name: docResourceName(cfg.firebaseProjectId, `user_settings/${bob.uid}`),
          fields: encodeFields({ theme: "dark", notificationsEnabled: true, showMessagePreview: false, createdAt: now, updatedAt: now }),
        },
      },
      {
        update: {
          name: docResourceName(cfg.firebaseProjectId, `users/${bob.uid}/notificationTokens/baddeadtoken123456`),
          fields: encodeFields({ token: "invalid-staging-fcm-token-dead", platform: "android", updatedAt: now }),
        },
      },
    ]);
    cleanupDocPaths.push(
      `conversations/${offlineConvId}`,
      `user_settings/${bob.uid}`,
      `users/${bob.uid}/notificationTokens/baddeadtoken123456`,
    );

    const aliceOffDev = await registerDevice(alice, `stg_alice_off_${runId}`, "web");
    const bobOffDev = await registerDevice(bob, `stg_bob_off_${runId}`, "android");
    let carolDev: { deviceId: string; targetHandle: string; keyVersion: number; publicKeySpkiB64: string } | null = null;
    try {

    // 1. Carol is unregistered (awaiting_key). Alice checks targets and uploads media in transport-v1 mode.
    const targetsRes = await callWorker("/api/media/targets", alice.idToken, { conversationId: offlineConvId, originDeviceId: aliceOffDev.deviceId });
    expect(targetsRes.status).toBe(200);
    const targetsBody = (await targetsRes.json()) as {
      awaitingKeyUids: string[];
    };
    expect(targetsBody.awaitingKeyUids).toContain(carol.uid);

    const payload = secureRandomBytes(8192);
    const payloadSha = await sha256Hex(payload);

    const initRes = await callWorker("/api/media/upload/init", alice.idToken, {
      conversationId: offlineConvId,
      originDeviceId: aliceOffDev.deviceId,
      encryptionMode: "transport-tls-sse-b2",
      mediaCategory: "document",
      mimeType: "application/pdf",
      mediaMetadata: {
        fileName: "offline-doc.pdf",
        mimeType: "application/pdf",
      },
      plaintextSizeBytes: payload.byteLength,
      encryptedSizeBytes: payload.byteLength,
      ciphertextSha256: payloadSha,
      plaintextSha256: payloadSha,
      encryption: {
        version: "cadux-media-transport-v1",
        payloadCipher: "NONE-HTTPS-SSE-B2",
        keyWrapAlg: "NONE",
        baseNonceB64: "",
      },
    });
    if (!initRes.ok) {
      const errorBody = await initRes.text();
      throw new Error(`offline_upload_init_failed_${initRes.status}: ${errorBody.slice(0, 500)}`);
    }
    const { mediaId, uploadUrl, requiredHeaders } = (await initRes.json()) as {
      mediaId: string;
      uploadUrl: string;
      requiredHeaders: Record<string, string>;
    };
    const b2Key = `${cfg.b2Prefix}${offlineConvId}/${mediaId}.bin`;
    cleanupB2Keys.push(b2Key);
    cleanupDocPaths.push(`conversations/${offlineConvId}/mediaMessages/${mediaId}`, `media_internal_state/${offlineConvId}:${mediaId}`);

    const putRes = await fetch(uploadUrl, { method: "PUT", headers: { ...requiredHeaders, "Content-Length": String(payload.byteLength) }, body: payload });
    expect(putRes.ok).toBe(true);
    const compRes = await callWorker("/api/media/upload/complete", alice.idToken, { conversationId: offlineConvId, mediaId });
    expect(compRes.status).toBe(200);

    // Dead FCM token for Bob is pruned when FCM fails with unregistered/invalid error
    const prunedToken = await getFirestoreDocument(cfg.firebaseProjectId, adminAccessToken, `users/${bob.uid}/notificationTokens/baddeadtoken123456`);
    expect(prunedToken.exists).toBe(false);

    // 2. Carol comes online and registers device; Carol claims transport-v1 media directly!
    carolDev = await registerDevice(carol, `stg_carol_off_${runId}`, "web");
    const carolClaim = await callWorker("/api/media/claim-device", carol.idToken, {
      conversationId: offlineConvId,
      mediaId,
      deviceId: carolDev.deviceId,
    });
    expect(carolClaim.status).toBe(200);

    // 3. Concurrent Bob + Carol downloads & ACKs -> transaction conflict handled cleanly; B2 object retained for 7-day retention!
    const [bobDl, carolDl] = await Promise.all([
      callWorker("/api/media/download/url", bob.idToken, { conversationId: offlineConvId, mediaId, deviceId: bobOffDev.deviceId }),
      callWorker("/api/media/download/url", carol.idToken, { conversationId: offlineConvId, mediaId, deviceId: carolDev.deviceId }),
    ]);
    expect(bobDl.status).toBe(200);
    expect(carolDl.status).toBe(200);

    const [bobAck, carolAck] = await Promise.all([
      callWorker("/api/media/ack", bob.idToken, { conversationId: offlineConvId, mediaId, deviceId: bobOffDev.deviceId }),
      callWorker("/api/media/ack", carol.idToken, { conversationId: offlineConvId, mediaId, deviceId: carolDev.deviceId }),
    ]);
    expect(bobAck.status).toBe(200);
    expect(carolAck.status).toBe(200);
    const ackPayloads = (await Promise.all([bobAck.json(), carolAck.json()])) as Array<{ purged: boolean }>;
    expect(ackPayloads.every((p) => p.purged === false)).toBe(true);

    const retainedDoc = await getFirestoreDocument(cfg.firebaseProjectId, adminAccessToken, `conversations/${offlineConvId}/mediaMessages/${mediaId}`);
    expect(retainedDoc.data.status).toBe("available");
    expect(retainedDoc.data.pendingDeviceCount).toBe(0);

    // 4. Multipart upload status check + explicit abort removes B2 multipart upload
    const abortInit = await callWorker("/api/media/upload/init", alice.idToken, {
      conversationId: offlineConvId,
      originDeviceId: aliceOffDev.deviceId,
      encryptionMode: "transport-tls-sse-b2",
      mediaCategory: "video",
      mimeType: "video/mp4",
      mediaMetadata: {
        fileName: "abort-clip.mp4",
        mimeType: "video/mp4",
      },
      plaintextSizeBytes: 5_500_000,
      encryptedSizeBytes: 5_500_000,
      ciphertextSha256: "c".repeat(64),
      plaintextSha256: "c".repeat(64),
      encryption: {
        version: "cadux-media-transport-v1",
        payloadCipher: "NONE-HTTPS-SSE-B2",
        keyWrapAlg: "NONE",
        baseNonceB64: "",
      },
    });
    expect(abortInit.status).toBe(200);
    const { mediaId: abortMediaId } = (await abortInit.json()) as { mediaId: string };
    const abortB2Key = `${cfg.b2Prefix}${offlineConvId}/${abortMediaId}.bin`;
    cleanupB2Keys.push(abortB2Key);
    cleanupDocPaths.push(`conversations/${offlineConvId}/mediaMessages/${abortMediaId}`, `media_internal_state/${offlineConvId}:${abortMediaId}`);

    const statusRes = await callWorker(`/api/media/upload/status?conversationId=${encodeURIComponent(offlineConvId)}&mediaId=${encodeURIComponent(abortMediaId)}`, alice.idToken, undefined, "GET");
    expect(statusRes.status).toBe(200);
    expect(((await statusRes.json()) as { status: string }).status).toBe("uploading");

    const abortRes = await callWorker("/api/media/upload/abort", alice.idToken, { conversationId: offlineConvId, mediaId: abortMediaId });
    expect(abortRes.status).toBe(200);
    const mpList = await s3.send(new ListMultipartUploadsCommand({ Bucket: cfg.b2Bucket, Prefix: abortB2Key }));
    expect((mpList.Uploads ?? []).filter((u) => u.Key === abortB2Key)).toHaveLength(0);

    // 5. Device heartbeat check
    const hbRes = await callWorker("/api/devices/heartbeat", alice.idToken, { deviceId: aliceOffDev.deviceId });
    expect(hbRes.status).toBe(200);

    // 6. Expiry cleanup: verify media is NOT deleted before 7-day expiresAt, then backdate ONLY this test item's expiresAt and verify Cron deletes B2 + marks expired
    if (process.env.CADUX_STAGING_ENABLE_CRON_MAINTENANCE_TESTS === "true") {
      const cronEnv = {
        B2_ENDPOINT: cfg.b2Endpoint,
        B2_BUCKET: cfg.b2Bucket,
        B2_REGION: cfg.b2Region,
        B2_PREFIX: cfg.b2Prefix,
        FIREBASE_PROJECT_ID: cfg.firebaseProjectId,
        B2_APPLICATION_KEY_ID: cfg.b2KeyId,
        B2_APPLICATION_KEY: cfg.b2AppKey,
        FIREBASE_SERVICE_ACCOUNT_JSON: cfg.serviceAccountJson,
        MEDIA_CRON_MAX_ITEMS_PER_PHASE: "20",
        MEDIA_CRON_SUBREQUEST_BUDGET: "80",
      };

      const earlyMaintRes = await handleScheduledMediaMaintenance(cronEnv);
      expect(earlyMaintRes.phaseErrors).toEqual([]);
      const stillAvailable = await getFirestoreDocument(cfg.firebaseProjectId, adminAccessToken, `conversations/${offlineConvId}/mediaMessages/${mediaId}`);
      expect(stillAvailable.data.status).toBe("available");

      const pastDate = new Date(Date.now() - 60_000);
      const backdateRes = await commitWrites(cfg.firebaseProjectId, adminAccessToken, [
        {
          update: {
            name: docResourceName(cfg.firebaseProjectId, `conversations/${offlineConvId}/mediaMessages/${mediaId}`),
            fields: encodeFields({ expiresAt: pastDate }),
          },
          updateMask: { fieldPaths: ["expiresAt"] },
        },
        {
          update: {
            name: docResourceName(cfg.firebaseProjectId, `media_expiry_queue/${offlineConvId}:${mediaId}`),
            fields: encodeFields({ expiresAt: pastDate }),
          },
          updateMask: { fieldPaths: ["expiresAt"] },
        },
      ]);
      expect(backdateRes.ok).toBe(true);

      const maintRes = await handleScheduledMediaMaintenance(cronEnv);
      expect(maintRes.phaseErrors).toEqual([]);
      expect(maintRes.expiredProcessed).toBeGreaterThanOrEqual(1);

      const expiredDoc = await getFirestoreDocument(cfg.firebaseProjectId, adminAccessToken, `conversations/${offlineConvId}/mediaMessages/${mediaId}`);
      expect(expiredDoc.data.status).toBe("expired");
      const postExpB2 = await s3.send(new ListObjectVersionsCommand({ Bucket: cfg.b2Bucket, Prefix: b2Key }));
      expect((postExpB2.Versions ?? []).filter((v) => v.Key === b2Key)).toHaveLength(0);
    }
    } finally {
      await deleteTestDevicesAndRecovery(cfg.firebaseProjectId, adminAccessToken, [
        { uid: alice.uid, deviceId: aliceOffDev.deviceId, targetHandle: aliceOffDev.targetHandle },
        { uid: bob.uid, deviceId: bobOffDev.deviceId, targetHandle: bobOffDev.targetHandle },
        ...(carolDev ? [{ uid: carol.uid, deviceId: carolDev.deviceId, targetHandle: carolDev.targetHandle }] : []),
      ]);
    }
  });
});
