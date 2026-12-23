import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseXML, XmlNode, XmlText } from "../src/awsXmlBuilder";
import {
  buildDeviceCertificatePayload,
  clearAuthCachesForTest,
  computeSpkiSha256Hex,
  verifyPeerDeviceCertificate,
} from "../src/auth";
import {
  assertValidObjectKey,
  buildMediaObjectKey,
  createB2StorageClient,
  parseB2Config,
  type B2StorageClient,
} from "../src/b2";
import {
  dispatchMediaAvailableFcm,
  TERMS_POLICY_HASH,
  TERMS_POLICY_VERSION,
} from "../src/firestore";
import {
  handleMediaWorkerRequest,
  handleScheduledMediaMaintenance,
} from "../src/handler";
import { clearRateLimitsForTest } from "../src/rateLimit";
import type { Env, PeerDeviceCertificate } from "../src/types";

const PROJECT_ID = "cadux-22a5d";

let rsaPrivateKey: CryptoKey;
let rsaPublicJwk: JsonWebKey & { kid?: string };
let saPrivateKeyPem: string;
let validEcdhPubSpkiB64: string;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function b64UrlJson(obj: unknown): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(obj)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function b64UrlBytes(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signUserIdToken(uid: string, nowSec: number, authTimeOffsetSec = -60): Promise<string> {
  const header = b64UrlJson({ alg: "RS256", kid: "test-kid-1", typ: "JWT" });
  const payload = b64UrlJson({
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    sub: uid,
    iat: nowSec - 10,
    auth_time: nowSec + authTimeOffsetSec,
    exp: nowSec + 3600,
  });
  const input = `${header}.${payload}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", rsaPrivateKey, new TextEncoder().encode(input));
  return `${input}.${b64UrlBytes(new Uint8Array(sig))}`;
}

async function signPayload(privateKey: CryptoKey, canonical: string): Promise<string> {
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(canonical),
  );
  return bytesToBase64(new Uint8Array(sig));
}

async function generateDeviceKeyMaterial() {
  const ik = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const ek = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const identityKeySpkiB64 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", ik.publicKey)));
  const publicKeySpkiB64 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", ek.publicKey)));
  return { ik, ek, identityKeySpkiB64, publicKeySpkiB64 };
}

async function requestChallengeFull(params: {
  token: string;
  action: "device_register" | "device_rotate_identity" | "recovery_register";
  deviceId?: string;
  env: Env;
  deps: Record<string, unknown>;
}): Promise<{ challenge: string; targetHandle?: string }> {
  const res = await handleMediaWorkerRequest(
    new Request("https://cadux-media-worker.workers.dev/api/devices/challenge", {
      method: "POST",
      headers: { Authorization: `Bearer ${params.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        action: params.action,
        ...(params.deviceId ? { deviceId: params.deviceId } : {}),
      }),
    }),
    params.env,
    params.deps,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { challenge: string; targetHandle?: string };
}

async function requestChallenge(params: {
  token: string;
  action: "device_register" | "device_rotate_identity" | "recovery_register";
  deviceId?: string;
  env: Env;
  deps: Record<string, unknown>;
}): Promise<string> {
  return (await requestChallengeFull(params)).challenge;
}

async function buildSignedPeerCertificate(params: {
  uid: string;
  targetHandle: string;
  identityKeySpkiB64: string;
  publicKeySpkiB64: string;
  keyVersion: number;
  signingPrivateKey: CryptoKey;
}): Promise<PeerDeviceCertificate> {
  const identityKeyFingerprint = await computeSpkiSha256Hex(params.identityKeySpkiB64);
  const payload = buildDeviceCertificatePayload({
    uid: params.uid,
    targetHandle: params.targetHandle,
    identityKeyFingerprint,
    publicKeySpkiB64: params.publicKeySpkiB64,
    keyVersion: params.keyVersion,
  });
  const signatureB64 = await signPayload(params.signingPrivateKey, payload);
  return {
    version: "cadux-device-cert-v1",
    uid: params.uid,
    targetHandle: params.targetHandle,
    identityKeyFingerprint,
    publicKeySpkiB64: params.publicKeySpkiB64,
    keyVersion: params.keyVersion,
    signatureB64,
  };
}

async function registerDeviceWithChallenge(params: {
  uid: string;
  token: string;
  deviceId: string;
  platform?: "android" | "web";
  deviceLabel?: string;
  fcmTokenHash?: string;
  keyVersion?: number;
  ik?: CryptoKeyPair;
  identityKeySpkiB64?: string;
  publicKeySpkiB64?: string;
  env: Env;
  deps: Record<string, unknown>;
}) {
  const mat = await generateDeviceKeyMaterial();
  const ik = params.ik ?? mat.ik;
  const identityKeySpkiB64 = params.identityKeySpkiB64 ?? mat.identityKeySpkiB64;
  const publicKeySpkiB64 = params.publicKeySpkiB64 ?? mat.publicKeySpkiB64;
  const keyVersion = params.keyVersion ?? 1;
  const chResp = await requestChallengeFull({
    token: params.token,
    action: "device_register",
    deviceId: params.deviceId,
    env: params.env,
    deps: params.deps,
  });
  const challenge = chResp.challenge;
  const targetHandle = chResp.targetHandle ?? "";
  const canonical = `cadux-device-key-v2:${params.uid}:${params.deviceId}:${keyVersion}:${publicKeySpkiB64}:${identityKeySpkiB64}:${challenge}`;
  const keySignatureB64 = await signPayload(ik.privateKey, canonical);
  const peerCertificate = await buildSignedPeerCertificate({
    uid: params.uid,
    targetHandle,
    identityKeySpkiB64,
    publicKeySpkiB64,
    keyVersion,
    signingPrivateKey: ik.privateKey,
  });

  const res = await handleMediaWorkerRequest(
    new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${params.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: params.deviceId,
        platform: params.platform ?? "android",
        ...(params.deviceLabel ? { deviceLabel: params.deviceLabel } : {}),
        ...(params.fcmTokenHash ? { fcmTokenHash: params.fcmTokenHash } : {}),
        publicKeySpkiB64,
        identityKeySpkiB64,
        keySignatureB64,
        peerCertificate,
        keyVersion,
        challenge,
      }),
    }),
    params.env,
    params.deps,
  );
  const body = (await res.json()) as Record<string, unknown>;
  return { res, body, ik, identityKeySpkiB64, publicKeySpkiB64, targetHandle, peerCertificate };
}

function makeEncryptionEnvelope(targets: Array<{ handle: string; keyVersion?: number }>, overridePubB64?: string) {
  const wrappedKeys: Record<string, { keyVersion: number; ephemeralPubB64: string; wrappedFekB64: string }> = {};
  for (const t of targets) {
    wrappedKeys[t.handle] = {
      keyVersion: t.keyVersion ?? 1,
      ephemeralPubB64: overridePubB64 ?? validEcdhPubSpkiB64,
      wrappedFekB64: bytesToBase64(new Uint8Array(48).fill(9)),
    };
  }
  return {
    version: "cadux-media-e2ee-v1" as const,
    payloadCipher: "AES-256-GCM-CHUNKED-V1" as const,
    keyWrapAlg: "ECDH-P256-HKDF-SHA256-AES256GCM" as const,
    baseNonceB64: bytesToBase64(new Uint8Array(12).fill(3)),
    wrappedKeys,
  };
}

function makeEncryptedMetadata() {
  return {
    ivB64: bytesToBase64(new Uint8Array(12).fill(1)),
    ciphertextB64: bytesToBase64(new Uint8Array(64).fill(2)),
  };
}

function makeEnv(overrides?: Partial<Env>): Env {
  return {
    B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
    B2_BUCKET: "cadux-media-temp",
    B2_REGION: "us-east-005",
    B2_PREFIX: "tmp/",
    FIREBASE_PROJECT_ID: PROJECT_ID,
    ALLOWED_ORIGINS: "https://cadux-22a5d.web.app,https://localhost,capacitor://localhost",
    MEDIA_MAX_FILE_BYTES: "52428800",
    MEDIA_CHUNK_BYTES: "5242880",
    MEDIA_RETENTION_SECONDS: "604800",
    MEDIA_UPLOAD_ABANDON_SECONDS: "86400",
    MEDIA_DEVICE_STALE_SECONDS: "2592000",
    MEDIA_PRESIGN_UPLOAD_TTL_SECONDS: "900",
    MEDIA_PRESIGN_DOWNLOAD_TTL_SECONDS: "300",
    B2_APPLICATION_KEY_ID: "test-key-id-005",
    B2_APPLICATION_KEY: "test-application-key-secret",
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: "service_account",
      project_id: PROJECT_ID,
      client_email: "cadux-test@cadux-22a5d.iam.gserviceaccount.com",
      private_key: saPrivateKeyPem,
      private_key_id: "sa-key-1",
    }),
    ...overrides,
  };
}

class InMemoryFirestoreMock {
  docs = new Map<string, { fields: Record<string, unknown>; updateTime: string }>();
  authUsers = new Map<string, { disabled?: boolean; validSince?: string }>();
  txCounter = 0;
  versionSeq = 0;
  activeTxs = new Set<string>();
  rolledBackTxs: string[] = [];
  txReads: Array<{ path: string; tx: string | null }> = [];
  txReadVersions = new Map<string, Map<string, string | null>>();
  txCollectionPrefixReads = new Map<string, Map<string, string>>();
  fcmCalls: Array<{ token: string; data: Record<string, string>; webpush?: Record<string, unknown> }> = [];
  injectFcmTransientOnce = false;
  injectCommitConflictRemaining = 0;
  failNextWritePrefix: string | null = null;
  failGetPrefix: string | null = null;
  failListCollection: string | null = null;
  onBeforeTxCommitOnce: ((txId: string, writes: Array<Record<string, unknown>>) => Promise<void> | void) | null = null;

  seed(path: string, data: Record<string, unknown>) {
    const fullName = `projects/${PROJECT_ID}/databases/(default)/documents/${path}`;
    this.versionSeq += 1;
    this.docs.set(fullName, {
      fields: this.toFirestoreFields(data),
      updateTime: `2026-12-22T12:00:${String(this.versionSeq).padStart(2, "0")}.000Z`,
    });
  }

  seedEligibleUser(uid: string, dobIso = "1995-05-01T00:00:00.000Z") {
    this.authUsers.set(uid, { disabled: false, validSince: "0" });
    this.seed(`user_private/${uid}`, { adultSelfDeclaration: true, dateOfBirth: dobIso });
    this.seed(`user_policy_acceptances/${uid}_terms_${TERMS_POLICY_VERSION}`, {
      accepted: true,
      policyVersion: TERMS_POLICY_VERSION,
      policyHash: TERMS_POLICY_HASH,
    });
    this.seed(`profiles/${uid}`, { accountStatus: "active", username: uid });
  }

  getData(path: string): Record<string, unknown> | null {
    const fullName = `projects/${PROJECT_ID}/databases/(default)/documents/${path}`;
    const entry = this.docs.get(fullName);
    return entry ? this.fromFirestoreFields(entry.fields) : null;
  }

  private toFirestoreValue(v: unknown): Record<string, unknown> {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === "boolean") return { booleanValue: v };
    if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === "string") {
      return /^\d{4}-\d{2}-\d{2}T/.test(v) ? { timestampValue: v } : { stringValue: v };
    }
    if (Array.isArray(v)) return { arrayValue: { values: v.map((i) => this.toFirestoreValue(i)) } };
    if (typeof v === "object") {
      return { mapValue: { fields: this.toFirestoreFields(v as Record<string, unknown>) } };
    }
    return { stringValue: String(v) };
  }

  private toFirestoreFields(obj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = this.toFirestoreValue(v);
    return out;
  }

  private fromFirestoreValue(v: Record<string, unknown>): unknown {
    if ("nullValue" in v) return null;
    if ("booleanValue" in v) return v.booleanValue;
    if ("integerValue" in v) return Number(v.integerValue);
    if ("doubleValue" in v) return v.doubleValue;
    if ("timestampValue" in v) return v.timestampValue;
    if ("stringValue" in v) return v.stringValue;
    if ("referenceValue" in v) return v.referenceValue;
    if ("arrayValue" in v) {
      const vals = (v.arrayValue as { values?: Array<Record<string, unknown>> })?.values ?? [];
      return vals.map((item) => this.fromFirestoreValue(item));
    }
    if ("mapValue" in v) {
      return this.fromFirestoreFields(((v.mapValue as { fields?: Record<string, unknown> })?.fields) ?? {});
    }
    return undefined;
  }

  private fromFirestoreFields(fields: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) out[k] = this.fromFirestoreValue(v as Record<string, unknown>);
    return out;
  }

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "mock-google-token", expires_in: 3600 });
    }
    if (url.includes("identitytoolkit.googleapis.com/") && url.endsWith("accounts:lookup")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { localId?: string[] };
      const uid = body.localId?.[0] ?? "";
      const rec = this.authUsers.get(uid);
      if (!rec) return Response.json({ users: [] });
      return Response.json({ users: [{ localId: uid, disabled: rec.disabled === true, validSince: rec.validSince ?? "0" }] });
    }
    if (url.startsWith("https://fcm.googleapis.com/")) {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        message?: { token: string; data: Record<string, string>; webpush?: Record<string, unknown> };
      };
      if (this.injectFcmTransientOnce) {
        this.injectFcmTransientOnce = false;
        return new Response("Service Unavailable", { status: 503 });
      }
      if (payload.message?.token === "dead-fcm-token-001") {
        return new Response(JSON.stringify({ error: { status: "NOT_FOUND", message: "UNREGISTERED" } }), { status: 404 });
      }
      if (payload.message) {
        this.fcmCalls.push({
          token: payload.message.token,
          data: payload.message.data,
          webpush: payload.message.webpush,
        });
      }
      return Response.json({ name: "projects/cadux-22a5d/messages/mock-fcm-1" });
    }
    if (url.endsWith(":beginTransaction")) {
      this.txCounter += 1;
      const txId = `tx-${this.txCounter}`;
      this.activeTxs.add(txId);
      this.txReadVersions.set(txId, new Map());
      this.txCollectionPrefixReads.set(txId, new Map());
      return Response.json({ transaction: txId });
    }
    if (url.endsWith(":rollback")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { transaction?: string };
      if (body.transaction) {
        this.activeTxs.delete(body.transaction);
        this.txReadVersions.delete(body.transaction);
        this.txCollectionPrefixReads.delete(body.transaction);
        this.rolledBackTxs.push(body.transaction);
      }
      return Response.json({});
    }
    if (url.endsWith(":commit")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        transaction?: string;
        writes?: Array<Record<string, unknown>>;
      };
      if (body.transaction && this.onBeforeTxCommitOnce) {
        const hook = this.onBeforeTxCommitOnce;
        this.onBeforeTxCommitOnce = null;
        await hook(body.transaction, body.writes ?? []);
      }
      if (this.injectCommitConflictRemaining > 0 && body.transaction) {
        this.injectCommitConflictRemaining -= 1;
        return new Response(
          JSON.stringify({ error: { code: 400, status: "FAILED_PRECONDITION", message: "the stored version does not match" } }),
          { status: 400 },
        );
      }
      if (body.transaction) {
        const readMap = this.txReadVersions.get(body.transaction);
        if (readMap) {
          for (const [docName, recordedVersion] of readMap.entries()) {
            const currentVersion = this.docs.get(docName)?.updateTime ?? null;
            if (currentVersion !== recordedVersion) {
              return new Response(
                JSON.stringify({ error: { code: 400, status: "ABORTED", message: "transaction read version conflict" } }),
                { status: 400 },
              );
            }
          }
        }
        const prefixMap = this.txCollectionPrefixReads.get(body.transaction);
        if (prefixMap) {
          for (const [prefix, recordedSig] of prefixMap.entries()) {
            const currentNames: string[] = [];
            for (const docName of this.docs.keys()) {
              if (docName.startsWith(prefix) && !docName.slice(prefix.length).includes("/")) {
                currentNames.push(docName);
              }
            }
            currentNames.sort();
            if (currentNames.join("|") !== recordedSig) {
              return new Response(
                JSON.stringify({ error: { code: 400, status: "ABORTED", message: "transaction collection read conflict" } }),
                { status: 400 },
              );
            }
          }
        }
      }
      if (this.failNextWritePrefix) {
        const prefix = this.failNextWritePrefix;
        const hits = (body.writes ?? []).some((w) => {
          const targetName = (w.delete as string) ?? (w.update as { name: string })?.name ?? "";
          return targetName.includes(prefix);
        });
        if (hits) {
          this.failNextWritePrefix = null;
          return new Response("Simulated Firestore outage", { status: 503 });
        }
      }
      for (const write of body.writes ?? []) {
        const pre = write.currentDocument as { exists?: boolean; updateTime?: string } | undefined;
        const targetName = (write.delete as string) ?? (write.update as { name: string })?.name;
        const existing = targetName ? this.docs.get(targetName) : undefined;
        if (pre?.exists === false && existing) {
          return new Response(JSON.stringify({ error: { status: "ALREADY_EXISTS" } }), { status: 400 });
        }
        if (pre?.exists === true && !existing) {
          return new Response(JSON.stringify({ error: { status: "NOT_FOUND" } }), { status: 400 });
        }
        if (pre?.updateTime && (!existing || existing.updateTime !== pre.updateTime)) {
          return new Response(JSON.stringify({ error: { status: "FAILED_PRECONDITION" } }), { status: 400 });
        }
      }
      for (const write of body.writes ?? []) {
        const delName = write.delete as string | undefined;
        if (delName) {
          this.docs.delete(delName);
          continue;
        }
        const upd = write.update as { name: string; fields: Record<string, unknown> } | undefined;
        if (upd) {
          const existing = this.docs.get(upd.name);
          const mask = (write.updateMask as { fieldPaths?: string[] } | undefined)?.fieldPaths;
          const nextFields = mask && existing
            ? { ...existing.fields, ...Object.fromEntries(mask.map((k) => [k, upd.fields[k]]).filter(([, v]) => v !== undefined)) }
            : upd.fields;
          this.versionSeq += 1;
          this.docs.set(upd.name, {
            fields: nextFields,
            updateTime: `2026-12-22T12:00:${String(this.versionSeq).padStart(2, "0")}.000Z`,
          });
        }
      }
      if (body.transaction) {
        this.activeTxs.delete(body.transaction);
        this.txReadVersions.delete(body.transaction);
        this.txCollectionPrefixReads.delete(body.transaction);
      }
      return Response.json({ writeResults: [] });
    }
    if (url.includes(":runQuery")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        transaction?: string;
        structuredQuery?: {
          from?: Array<{ collectionId: string }>;
          where?: { fieldFilter?: { field?: { fieldPath: string }; op: string; value: Record<string, unknown> } };
          orderBy?: Array<{ field?: { fieldPath: string }; direction?: string }>;
          startAt?: { values?: Array<Record<string, unknown>>; before?: boolean };
          limit?: number;
        };
      };
      const col = body.structuredQuery?.from?.[0]?.collectionId ?? "";
      const filter = body.structuredQuery?.where?.fieldFilter;
      const orderBy = body.structuredQuery?.orderBy ?? [];
      const startAt = body.structuredQuery?.startAt;
      const limit = body.structuredQuery?.limit ?? 50;

      const rawParent = url.includes("/documents/")
        ? (url.split("/documents/")[1] ?? "").replace(/:runQuery$/, "").replace(/\/+$/, "")
        : "";
      const parentRel = rawParent
        ? rawParent.split("/").map((seg) => decodeURIComponent(seg)).join("/")
        : "";
      const requiredPrefix = parentRel
        ? `projects/${PROJECT_ID}/databases/(default)/documents/${parentRel}/${col}/`
        : null;

      const matched: Array<{ name: string; entry: { fields: Record<string, unknown>; updateTime: string }; data: Record<string, unknown> }> = [];
      for (const [name, entry] of this.docs.entries()) {
        if (requiredPrefix) {
          if (!name.startsWith(requiredPrefix) || name.slice(requiredPrefix.length).includes("/")) continue;
        } else if (!name.includes(`/${col}/`)) {
          continue;
        }
        const data = this.fromFirestoreFields(entry.fields);
        if (filter?.field?.fieldPath) {
          const targetVal = this.fromFirestoreValue(filter.value);
          const actualVal = data[filter.field.fieldPath];
          if (filter.op === "LESS_THAN_OR_EQUAL" && typeof actualVal === "string" && typeof targetVal === "string") {
            if (actualVal > targetVal) continue;
          } else if (filter.op === "ARRAY_CONTAINS" && Array.isArray(actualVal)) {
            if (!actualVal.includes(targetVal)) continue;
          } else if (filter.op === "EQUAL" && actualVal !== targetVal) {
            continue;
          }
        }
        matched.push({ name, entry, data });
      }
      if (body.transaction) {
        const readMap = this.txReadVersions.get(body.transaction);
        if (readMap) {
          for (const item of matched) {
            if (!readMap.has(item.name)) readMap.set(item.name, item.entry.updateTime);
          }
        }
        if (requiredPrefix) {
          const prefixMap = this.txCollectionPrefixReads.get(body.transaction);
          if (prefixMap) {
            const allUnderPrefix = Array.from(this.docs.keys())
              .filter((n) => n.startsWith(requiredPrefix) && !n.slice(requiredPrefix.length).includes("/"))
              .sort();
            prefixMap.set(requiredPrefix, allUnderPrefix.join("|"));
          }
        }
      }

      if (orderBy.length > 0) {
        matched.sort((a, b) => {
          for (const ord of orderBy) {
            const fp = ord.field?.fieldPath ?? "__name__";
            const va = fp === "__name__" ? a.name : String(a.data[fp] ?? "");
            const vb = fp === "__name__" ? b.name : String(b.data[fp] ?? "");
            if (va !== vb) {
              return ord.direction === "DESCENDING" ? vb.localeCompare(va) : va.localeCompare(vb);
            }
          }
          return 0;
        });
      }

      let filtered = matched;
      if (startAt?.values && orderBy.length > 0) {
        const cursorVals = startAt.values.map((v) => String(this.fromFirestoreValue(v) ?? ""));
        const before = startAt.before === true;
        filtered = matched.filter((item) => {
          for (let i = 0; i < orderBy.length && i < cursorVals.length; i += 1) {
            const fp = orderBy[i].field?.fieldPath ?? "__name__";
            const itemVal = fp === "__name__" ? item.name : String(item.data[fp] ?? "");
            const curVal = cursorVals[i];
            if (itemVal !== curVal) {
              return orderBy[i].direction === "DESCENDING" ? itemVal < curVal : itemVal > curVal;
            }
          }
          return before;
        });
      }

      const rows = filtered.slice(0, limit).map((item) => ({
        document: { name: item.name, fields: item.entry.fields, updateTime: item.entry.updateTime },
      }));
      return Response.json(rows.length > 0 ? rows : [{}]);
    }
    if (url.includes("/documents") && init?.method === "GET") {
      const parsedUrl = new URL(url);
      const txParam = parsedUrl.searchParams.get("transaction");
      const rawAfterDocs = (parsedUrl.pathname.split("/documents/")[1] ?? "").replace(/\/+$/, "");
      const cleanPath = rawAfterDocs.split("/").map((seg) => decodeURIComponent(seg)).join("/");
      if (parsedUrl.searchParams.has("pageSize")) {
        const pageSize = Number(parsedUrl.searchParams.get("pageSize") ?? 50);
        const pageToken = parsedUrl.searchParams.get("pageToken") ?? "";
        const parts = cleanPath.split("/");
        const colName = parts.pop() ?? "";
        if (this.failListCollection && colName === this.failListCollection) {
          return new Response("Simulated list error", { status: 500 });
        }
        const parentRel = parts.join("/");
        const prefix = parentRel
          ? `projects/${PROJECT_ID}/databases/(default)/documents/${parentRel}/${colName}/`
          : `projects/${PROJECT_ID}/databases/(default)/documents/${colName}/`;
        const allMatching: Array<{ name: string; fields: Record<string, unknown>; updateTime: string }> = [];
        for (const [name, entry] of this.docs.entries()) {
          if (name.startsWith(prefix) && !name.slice(prefix.length).includes("/")) {
            allMatching.push({ name, fields: entry.fields, updateTime: entry.updateTime });
          }
        }
        allMatching.sort((a, b) => a.name.localeCompare(b.name));
        const afterCursor = pageToken
          ? allMatching.filter((d) => d.name > pageToken)
          : allMatching;
        const pageDocs = afterCursor.slice(0, pageSize);
        const nextPageToken = afterCursor.length > pageSize ? pageDocs[pageDocs.length - 1]?.name : undefined;
        return Response.json({
          documents: pageDocs,
          ...(nextPageToken ? { nextPageToken } : {}),
        });
      }
      if (this.failGetPrefix && cleanPath.startsWith(this.failGetPrefix)) {
        return new Response("Simulated Firestore read failure", { status: 500 });
      }
      this.txReads.push({ path: cleanPath, tx: txParam });
      const fullName = `projects/${PROJECT_ID}/databases/(default)/documents/${cleanPath}`;
      const doc = this.docs.get(fullName);
      if (txParam) {
        const readMap = this.txReadVersions.get(txParam);
        if (readMap && !readMap.has(fullName)) {
          readMap.set(fullName, doc ? doc.updateTime : null);
        }
      }
      if (!doc) return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      return Response.json({ name: fullName, fields: doc.fields, updateTime: doc.updateTime });
    }
    return new Response("Not mocked: " + url, { status: 500 });
  };
}

function makeMockB2(): B2StorageClient & {
  deleteCalls: string[];
  abortCalls: string[];
  versionPayloads: Map<string, string>;
  latestVersionByKey: Map<string, string>;
  putObjectVersion: (objectKey: string, versionId: string, payload: string, size?: number) => void;
} {
  const deleteCalls: string[] = [];
  const abortCalls: string[] = [];
  const versionPayloads = new Map<string, string>();
  const latestVersionByKey = new Map<string, string>();

  const client: B2StorageClient & {
    deleteCalls: string[];
    abortCalls: string[];
    versionPayloads: Map<string, string>;
    latestVersionByKey: Map<string, string>;
    putObjectVersion: (objectKey: string, versionId: string, payload: string, size?: number) => void;
  } = {
    deleteCalls,
    abortCalls,
    versionPayloads,
    latestVersionByKey,
    putObjectVersion(objectKey: string, versionId: string, payload: string) {
      versionPayloads.set(`${objectKey}@${versionId}`, payload);
      latestVersionByKey.set(objectKey, versionId);
    },
    config: {
      endpoint: "https://s3.us-east-005.backblazeb2.com",
      bucket: "cadux-media-temp",
      region: "us-east-005",
      prefix: "tmp/",
    },
    presignSinglePut: vi.fn(async ({ objectKey }) => {
      if (!latestVersionByKey.has(objectKey)) {
        client.putObjectVersion(objectKey, "4_v1_initial", "ciphertext-v1");
      }
      return {
        url: `https://s3.us-east-005.backblazeb2.com/cadux-media-temp/${objectKey}?X-Amz-Signature=mock`,
        requiredHeaders: { "Content-Type": "application/octet-stream", "x-amz-server-side-encryption": "AES256" },
      };
    }),
    createMultipartUpload: vi.fn(async () => ({ uploadId: "b2_mp_upload_1" })),
    presignUploadPart: vi.fn(async ({ objectKey, partNumber }) => ({
      partNumber,
      url: `https://s3.us-east-005.backblazeb2.com/cadux-media-temp/${objectKey}?partNumber=${partNumber}`,
      expiresInSeconds: 900,
    })),
    listUploadedParts: vi.fn(async () => [{ partNumber: 1, eTag: "\"etag-1\"", size: 5_242_880 }]),
    completeMultipartUpload: vi.fn(async () => ({ eTag: "\"final-etag\"", versionId: "4_z123_v1" })),
    abortMultipartUpload: vi.fn(async ({ uploadId }) => {
      abortCalls.push(uploadId);
    }),
    headObject: vi.fn(async ({ objectKey, versionId }) => {
      const vId = versionId ?? latestVersionByKey.get(objectKey) ?? "4_v1_initial";
      return {
        exists: true,
        contentLength: 1024,
        eTag: `"etag-${vId}"`,
        versionId: vId,
        serverSideEncryption: "AES256",
      };
    }),
    presignDownload: vi.fn(async ({ objectKey, versionId }) => ({
      url: `https://s3.us-east-005.backblazeb2.com/cadux-media-temp/${objectKey}?versionId=${encodeURIComponent(versionId)}&X-Amz-Signature=dl`,
    })),
    deleteObjectAllVersions: vi.fn(async ({ objectKey }) => {
      deleteCalls.push(objectKey);
      return { deletedVersions: 1, hadObjects: true };
    }),
    checkBucketAccess: vi.fn(async () => true),
  };
  return client;
}

beforeAll(async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  rsaPrivateKey = keyPair.privateKey;
  const exportedPub = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey & { kid?: string };
  exportedPub.kid = "test-kid-1";
  rsaPublicJwk = exportedPub;

  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
  saPrivateKeyPem = `-----BEGIN PRIVATE KEY-----\n${bytesToBase64(pkcs8)}\n-----END PRIVATE KEY-----`;

  const ecdhPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  validEcdhPubSpkiB64 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", ecdhPair.publicKey)));
});

afterEach(() => {
  clearAuthCachesForTest();
  clearRateLimitsForTest();
});

describe("cadux-media-worker P0/P1 security remediation", () => {
  it("minimizes /health disclosure, enforces CORS localhost policy, and blocks revoked/disabled auth sessions", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    fs.seedEligibleUser("user_alice_1");

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: makeMockB2() };

    // Health + B2 client presign guarantees
    const b2Real = createB2StorageClient(env);
    const putPresign = await b2Real.presignSinglePut({
      objectKey: "tmp/dm_conversation123/med_abc12345.bin",
      contentLength: 2048,
      expiresInSeconds: 900,
    });
    expect(putPresign.url).toContain("https://s3.us-east-005.backblazeb2.com/cadux-media-temp/");
    expect(putPresign.url).not.toContain("x-amz-sdk-checksum-algorithm");
    expect(putPresign.requiredHeaders["x-amz-server-side-encryption"]).toBe("AES256");

    await expect(
      b2Real.presignDownload({
        objectKey: "tmp/dm_conversation123/med_abc12345.bin",
        versionId: "",
        expiresInSeconds: 300,
      }),
    ).rejects.toThrow("missing_b2_version_id");
    const dlPresign = await b2Real.presignDownload({
      objectKey: "tmp/dm_conversation123/med_abc12345.bin",
      versionId: "4_ver_pinned_1",
      expiresInSeconds: 300,
    });
    expect(dlPresign.url).toContain("versionId=4_ver_pinned_1");

    const healthRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/health"),
      env,
      deps,
    );
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    expect(healthBody).toEqual({ status: "ok", service: "cadux-media-worker" });
    expect(buildMediaObjectKey("tmp/", "dm_conversation123", "med_abc12345")).toBe("tmp/dm_conversation123/med_abc12345.bin");
    expect(() => assertValidObjectKey("tmp/", "tmp/../secret/med_abc12345.bin")).toThrow();

    // Production CORS rejects arbitrary http://localhost:5173 when ALLOW_LOCALHOST_ORIGINS is unset
    const corsDenied = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/health", {
        headers: { Origin: "http://localhost:5173" },
      }),
      env,
      deps,
    );
    expect(corsDenied.status).toBe(403);

    // Revoked session (validSince > auth_time) rejected with 401
    fs.authUsers.set("user_alice_1", { disabled: false, validSince: String(nowSec - 10) });
    const oldToken = await signUserIdToken("user_alice_1", nowSec, -60);
    const revokedRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/challenge", {
        method: "POST",
        headers: { Authorization: `Bearer ${oldToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "device_register", deviceId: "dev_alice_1" }),
      }),
      env,
      deps,
    );
    expect(revokedRes.status).toBe(401);

    // Disabled user rejected with 401
    clearAuthCachesForTest();
    fs.authUsers.set("user_alice_1", { disabled: true, validSince: "0" });
    const disabledRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/challenge", {
        method: "POST",
        headers: { Authorization: `Bearer ${oldToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "device_register", deviceId: "dev_alice_1" }),
      }),
      env,
      deps,
    );
    expect(disabledRes.status).toBe(401);
  });

  it("enforces device identity pinning, challenge anti-replay, reserved ID rejection, recovery trust, and strict DER", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seed("conversations/dm_ab_case1", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: makeMockB2() };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);

    // 1. Reserved device IDs rejected
    for (const reserved of ["__recovery__", "__awaiting_key__", "__custom__"]) {
      const chRes = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/devices/challenge", {
          method: "POST",
          headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ action: "device_register", deviceId: reserved }),
        }),
        env,
        deps,
      );
      expect(chRes.status).toBe(400);
    }

    // 2. Register Bob's device v1
    const bobReg1 = await registerDeviceWithChallenge({
      uid: "user_bob_2",
      token: bobToken,
      deviceId: "dev_bob_pixel8",
      deviceLabel: "Bob Private Label",
      env,
      deps,
    });
    expect(bobReg1.res.status).toBe(200);
    const bobHandle = bobReg1.body.targetHandle as string;
    expect(bobHandle).toMatch(/^tgt_[a-f0-9]{24}$/);

    // 3. Same-version replay (keyVersion: 1 again) rejected with 409
    const sameVerChallenge = await requestChallenge({
      token: bobToken, action: "device_register", deviceId: "dev_bob_pixel8", env, deps,
    });
    const newEk = (await generateDeviceKeyMaterial()).publicKeySpkiB64;
    const sameVerSig = await signPayload(
      bobReg1.ik.privateKey,
      `cadux-device-key-v2:user_bob_2:dev_bob_pixel8:1:${newEk}:${bobReg1.identityKeySpkiB64}:${sameVerChallenge}`,
    );
    const sameVerCert = await buildSignedPeerCertificate({
      uid: "user_bob_2",
      targetHandle: bobHandle,
      identityKeySpkiB64: bobReg1.identityKeySpkiB64,
      publicKeySpkiB64: newEk,
      keyVersion: 1,
      signingPrivateKey: bobReg1.ik.privateKey,
    });
    const sameVerRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "dev_bob_pixel8",
          platform: "android",
          publicKeySpkiB64: newEk,
          identityKeySpkiB64: bobReg1.identityKeySpkiB64,
          keySignatureB64: sameVerSig,
          peerCertificate: sameVerCert,
          keyVersion: 1,
          challenge: sameVerChallenge,
        }),
      }),
      env,
      deps,
    );
    expect(sameVerRes.status).toBe(409);

    // 4. Silent identity-key substitution on dev_bob_pixel8 with keyVersion: 2 rejected (403)
    const attackerMat = await generateDeviceKeyMaterial();
    const hijackChallenge = await requestChallenge({
      token: bobToken, action: "device_register", deviceId: "dev_bob_pixel8", env, deps,
    });
    const hijackSig = await signPayload(
      attackerMat.ik.privateKey,
      `cadux-device-key-v2:user_bob_2:dev_bob_pixel8:2:${attackerMat.publicKeySpkiB64}:${attackerMat.identityKeySpkiB64}:${hijackChallenge}`,
    );
    const hijackCert = await buildSignedPeerCertificate({
      uid: "user_bob_2",
      targetHandle: bobHandle,
      identityKeySpkiB64: attackerMat.identityKeySpkiB64,
      publicKeySpkiB64: attackerMat.publicKeySpkiB64,
      keyVersion: 2,
      signingPrivateKey: attackerMat.ik.privateKey,
    });
    const hijackRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "dev_bob_pixel8",
          platform: "android",
          publicKeySpkiB64: attackerMat.publicKeySpkiB64,
          identityKeySpkiB64: attackerMat.identityKeySpkiB64,
          keySignatureB64: hijackSig,
          peerCertificate: hijackCert,
          keyVersion: 2,
          challenge: hijackChallenge,
        }),
      }),
      env,
      deps,
    );
    expect(hijackRes.status).toBe(403);

    // 5. Consume a valid challenge on keyVersion 2, then replay that same challenge on keyVersion 3 (rejected 403)
    const validCh2 = await requestChallenge({
      token: bobToken, action: "device_register", deviceId: "dev_bob_pixel8", env, deps,
    });
    const sig2 = await signPayload(
      bobReg1.ik.privateKey,
      `cadux-device-key-v2:user_bob_2:dev_bob_pixel8:2:${newEk}:${bobReg1.identityKeySpkiB64}:${validCh2}`,
    );
    const cert2 = await buildSignedPeerCertificate({
      uid: "user_bob_2",
      targetHandle: bobHandle,
      identityKeySpkiB64: bobReg1.identityKeySpkiB64,
      publicKeySpkiB64: newEk,
      keyVersion: 2,
      signingPrivateKey: bobReg1.ik.privateKey,
    });
    const okV2Res = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "dev_bob_pixel8",
          platform: "android",
          publicKeySpkiB64: newEk,
          identityKeySpkiB64: bobReg1.identityKeySpkiB64,
          keySignatureB64: sig2,
          peerCertificate: cert2,
          keyVersion: 2,
          challenge: validCh2,
        }),
      }),
      env,
      deps,
    );
    expect(okV2Res.status).toBe(200);

    const ekV3 = (await generateDeviceKeyMaterial()).publicKeySpkiB64;
    const replaySig = await signPayload(
      bobReg1.ik.privateKey,
      `cadux-device-key-v2:user_bob_2:dev_bob_pixel8:3:${ekV3}:${bobReg1.identityKeySpkiB64}:${validCh2}`,
    );
    const replayCert = await buildSignedPeerCertificate({
      uid: "user_bob_2",
      targetHandle: bobHandle,
      identityKeySpkiB64: bobReg1.identityKeySpkiB64,
      publicKeySpkiB64: ekV3,
      keyVersion: 3,
      signingPrivateKey: bobReg1.ik.privateKey,
    });
    const replayRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "dev_bob_pixel8",
          platform: "android",
          publicKeySpkiB64: ekV3,
          identityKeySpkiB64: bobReg1.identityKeySpkiB64,
          keySignatureB64: replaySig,
          peerCertificate: replayCert,
          keyVersion: 3,
          challenge: validCh2,
        }),
      }),
      env,
      deps,
    );
    expect(replayRes.status).toBe(403);

    // 6. Strict DER rejects trailing garbage bytes on a valid signature
    const derWithTrailingChallenge = await requestChallenge({
      token: bobToken, action: "device_register", deviceId: "dev_bob_pixel8", env, deps,
    });
    const fakeTrailingDer = bytesToBase64(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0xde, 0xad]));
    const badDerRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "dev_bob_pixel8",
          platform: "android",
          publicKeySpkiB64: newEk,
          identityKeySpkiB64: bobReg1.identityKeySpkiB64,
          keySignatureB64: fakeTrailingDer,
          peerCertificate: cert2,
          keyVersion: 3,
          challenge: derWithTrailingChallenge,
        }),
      }),
      env,
      deps,
    );
    expect(badDerRes.status).toBe(400);

    // 7. Authorized identity-key rotation with previousIdentitySignatureB64 succeeds
    const rotChallenge = await requestChallenge({
      token: bobToken, action: "device_rotate_identity", deviceId: "dev_bob_pixel8", env, deps,
    });
    const newIdentityMat = await generateDeviceKeyMaterial();
    const rotNewSig = await signPayload(
      newIdentityMat.ik.privateKey,
      `cadux-device-key-v2:user_bob_2:dev_bob_pixel8:3:${newIdentityMat.publicKeySpkiB64}:${newIdentityMat.identityKeySpkiB64}:${rotChallenge}`,
    );
    const rotPrevSig = await signPayload(
      bobReg1.ik.privateKey,
      `cadux-device-identity-rotate-v2:user_bob_2:dev_bob_pixel8:3:${newIdentityMat.identityKeySpkiB64}:${newIdentityMat.publicKeySpkiB64}:${rotChallenge}`,
    );
    const rotCert = await buildSignedPeerCertificate({
      uid: "user_bob_2",
      targetHandle: bobHandle,
      identityKeySpkiB64: newIdentityMat.identityKeySpkiB64,
      publicKeySpkiB64: newIdentityMat.publicKeySpkiB64,
      keyVersion: 3,
      signingPrivateKey: newIdentityMat.ik.privateKey,
    });
    const rotOk = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "dev_bob_pixel8",
          platform: "android",
          publicKeySpkiB64: newIdentityMat.publicKeySpkiB64,
          identityKeySpkiB64: newIdentityMat.identityKeySpkiB64,
          keySignatureB64: rotNewSig,
          previousIdentitySignatureB64: rotPrevSig,
          peerCertificate: rotCert,
          keyVersion: 3,
          challenge: rotChallenge,
        }),
      }),
      env,
      deps,
    );
    expect(rotOk.status).toBe(200);

    // 8. Unauthorized recovery key registration (self-signed without active device) rejected (403)
    const recMat = await generateDeviceKeyMaterial();
    const recChallenge = await requestChallenge({ token: bobToken, action: "recovery_register", env, deps });
    const fakeRecSig = await signPayload(
      attackerMat.ik.privateKey,
      `cadux-recovery-key-v2:user_bob_2:1:${recMat.publicKeySpkiB64}:${recChallenge}`,
    );
    const unauthRecRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/recovery-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          recoveryPublicKeySpkiB64: recMat.publicKeySpkiB64,
          identityKeySpkiB64: attackerMat.identityKeySpkiB64,
          keySignatureB64: fakeRecSig,
          keyVersion: 1,
          challenge: recChallenge,
        }),
      }),
      env,
      deps,
    );
    expect(unauthRecRes.status).toBe(403);

    // Authorized recovery key signed by Bob's active rotated device key succeeds (keyVersion 2)
    const recChallenge2 = await requestChallenge({ token: bobToken, action: "recovery_register", env, deps });
    const authRecSig = await signPayload(
      newIdentityMat.ik.privateKey,
      `cadux-recovery-key-v2:user_bob_2:2:${recMat.publicKeySpkiB64}:${recChallenge2}`,
    );
    const authRecRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/recovery-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          authorizingDeviceId: "dev_bob_pixel8",
          recoveryPublicKeySpkiB64: recMat.publicKeySpkiB64,
          identityKeySpkiB64: newIdentityMat.identityKeySpkiB64,
          keySignatureB64: authRecSig,
          keyVersion: 2,
          challenge: recChallenge2,
        }),
      }),
      env,
      deps,
    );
    expect(authRecRes.status).toBe(200);

    // Recovery key version downgrade (2 -> 1) rejected (409)
    const recChallenge3 = await requestChallenge({ token: bobToken, action: "recovery_register", env, deps });
    const downgradeRecSig = await signPayload(
      newIdentityMat.ik.privateKey,
      `cadux-recovery-key-v2:user_bob_2:1:${recMat.publicKeySpkiB64}:${recChallenge3}`,
    );
    const downgradeRecRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/recovery-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          authorizingDeviceId: "dev_bob_pixel8",
          recoveryPublicKeySpkiB64: recMat.publicKeySpkiB64,
          identityKeySpkiB64: newIdentityMat.identityKeySpkiB64,
          keySignatureB64: downgradeRecSig,
          keyVersion: 1,
          challenge: recChallenge3,
        }),
      }),
      env,
      deps,
    );
    expect(downgradeRecRes.status).toBe(409);

    // 9. Alice targets discovery returns opaque handles only (never peer deviceId, label, or fcmTokenHash)
    await registerDeviceWithChallenge({
      uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps,
    });
    const targetsRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/targets", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_ab_case1", originDeviceId: "dev_alice_1" }),
      }),
      env,
      deps,
    );
    expect(targetsRes.status).toBe(200);
    const targetsBody = (await targetsRes.json()) as { targetDevices: Array<Record<string, unknown>> };
    expect(targetsBody.targetDevices).toHaveLength(1);
    expect(targetsBody.targetDevices[0].targetHandle).toBe(bobHandle);
    expect(targetsBody.targetDevices[0].deviceId).toBeUndefined();
    expect(targetsBody.targetDevices[0].keySignatureB64).toBeUndefined();
    expect(targetsBody.targetDevices[0].peerCertificate).toEqual(rotCert);
    expect(targetsBody.targetDevices[0].identityKeyFingerprint).toBe(rotCert.identityKeyFingerprint);
    expect(await verifyPeerDeviceCertificate({
      certificate: targetsBody.targetDevices[0].peerCertificate as PeerDeviceCertificate,
      identityKeySpkiB64: targetsBody.targetDevices[0].identityKeySpkiB64 as string,
    })).toBe(true);
    expect(JSON.stringify(targetsBody)).not.toContain("dev_bob_pixel8");
    expect(JSON.stringify(targetsBody)).not.toContain("Bob Private Label");
    expect(JSON.stringify(targetsBody)).not.toContain(rotChallenge);
  });

  it("isolates server-generated mediaId/queues across conversations, hides private fields, and pins download VersionId against later PUTs", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seedEligibleUser("user_eve_3");
    fs.seed("conversations/dm_alice_bob", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });
    fs.seed("conversations/dm_eve_bob", { kind: "direct", memberIds: ["user_eve_3", "user_bob_2"], disappearingAfterSeconds: 0 });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);
    const eveToken = await signUserIdToken("user_eve_3", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", fcmTokenHash: "a".repeat(32), env, deps });
    const bobReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_1", env, deps });
    await registerDeviceWithChallenge({ uid: "user_eve_3", token: eveToken, deviceId: "dev_eve_1", env, deps });
    const bobHandle = bobReg.body.targetHandle as string;

    // 1. Alice uploads media in dm_alice_bob (client passes forged mediaId — server ignores & generates CSPRNG ID)
    const aliceInit = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          mediaId: "med_attacker_chosen",
          conversationId: "dm_alice_bob",
          originDeviceId: "dev_alice_1",
          mediaCategory: "image",
          mimeType: "image/jpeg",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 1000,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
        }),
      }),
      env,
      deps,
    );
    expect(aliceInit.status).toBe(200);
    const aliceInitBody = (await aliceInit.json()) as { mediaId: string };
    expect(aliceInitBody.mediaId).not.toBe("med_attacker_chosen");
    expect(aliceInitBody.mediaId).toMatch(/^med_[a-z0-9]+_[a-f0-9]{32}$/);

    const aliceMediaId = aliceInitBody.mediaId;
    const sharedMediaDoc = fs.getData(`conversations/dm_alice_bob/mediaMessages/${aliceMediaId}`);
    expect(sharedMediaDoc).not.toBeNull();
    // Private metadata must NOT live on shared mediaMessages
    expect(sharedMediaDoc?.originDeviceId).toBeUndefined();
    expect(sharedMediaDoc?.originFcmTokenHash).toBeUndefined();
    expect(sharedMediaDoc?.targetKeys).toBeUndefined();
    expect(sharedMediaDoc?.wrappedKeys).toBeUndefined();
    expect((sharedMediaDoc?.encryptionHeader as Record<string, unknown>)?.wrappedKeys).toBeUndefined();
    expect(sharedMediaDoc?.b2ObjectKey).toBeUndefined();
    expect(sharedMediaDoc?.fileName).toBeUndefined();

    // 2. Eve attempts cross-conversation overwrite attack targeting Alice's mediaId in dm_eve_bob
    const eveInit = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${eveToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          mediaId: aliceMediaId,
          conversationId: "dm_eve_bob",
          originDeviceId: "dev_eve_1",
          mediaCategory: "document",
          mimeType: "application/pdf",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 1000,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "c".repeat(64),
          plaintextSha256: "d".repeat(64),
          encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
        }),
      }),
      env,
      deps,
    );
    expect(eveInit.status).toBe(200);
    const eveMediaId = ((await eveInit.json()) as { mediaId: string }).mediaId;
    expect(eveMediaId).not.toBe(aliceMediaId);

    // Alice's expiry & timeout docs remain completely intact and scoped to dm_alice_bob
    expect(fs.getData(`media_expiry_queue/dm_alice_bob:${aliceMediaId}`)?.conversationId).toBe("dm_alice_bob");
    expect(fs.getData(`media_upload_timeouts/dm_alice_bob:${aliceMediaId}`)?.conversationId).toBe("dm_alice_bob");
    expect(fs.getData(`media_expiry_queue/dm_eve_bob:${eveMediaId}`)?.conversationId).toBe("dm_eve_bob");

    // 3. Complete Alice's upload with exact version "4_v1_verified"
    const objKey = `tmp/dm_alice_bob/${aliceMediaId}.bin`;
    b2.putObjectVersion(objKey, "4_v1_verified", "legit-ciphertext");
    const compRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_alice_bob", mediaId: aliceMediaId }),
      }),
      env,
      deps,
    );
    expect(compRes.status).toBe(200);
    expect(((await compRes.json()) as { b2VersionId: string }).b2VersionId).toBe("4_v1_verified");

    // Attacker overwrites B2 object AFTER /upload/complete using old single-PUT URL ("4_v2_evil")
    b2.putObjectVersion(objKey, "4_v2_evil", "substituted-evil-ciphertext");

    // Recipient download URL MUST remain pinned to "4_v1_verified", never "4_v2_evil"
    const dlRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_alice_bob", mediaId: aliceMediaId, deviceId: "dev_bob_1" }),
      }),
      env,
      deps,
    );
    expect(dlRes.status).toBe(200);
    const dlBody = (await dlRes.json()) as { downloadUrl: string; b2VersionId: string; wrappedKey: Record<string, unknown> };
    expect(dlBody.b2VersionId).toBe("4_v1_verified");
    expect(dlBody.downloadUrl).toContain("versionId=4_v1_verified");
    expect(dlBody.wrappedKey).toBeTruthy();

    // Missing VersionId from B2 aborts upload completion instead of becoming available
    const missingVerRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${eveToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_eve_bob", mediaId: eveMediaId }),
      }),
      env,
      deps,
    );
    expect(missingVerRes.status).toBe(200); // has initial mock version
    // Test explicit empty versionId from B2 headObject
    (b2.headObject as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      exists: true, contentLength: 1024, eTag: "\"e\"", versionId: null, serverSideEncryption: "AES256",
    });
    const aliceInit2 = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_alice_bob",
          originDeviceId: "dev_alice_1",
          mediaCategory: "image",
          mimeType: "image/jpeg",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 1000,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
        }),
      }),
      env,
      deps,
    );
    const aliceMedia2 = ((await aliceInit2.json()) as { mediaId: string }).mediaId;
    const failNoVer = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_alice_bob", mediaId: aliceMedia2 }),
      }),
      env,
      deps,
    );
    expect(failNoVer.status).toBe(409);
    expect(fs.getData(`conversations/dm_alice_bob/mediaMessages/${aliceMedia2}`)?.status).toBe("aborted");
  });

  it("maintains strict transaction & deletion consistency across conflicts, concurrent races, and partial purge failures", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seed("conversations/dm_tx_case1", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });
    fs.seed("users/user_bob_2/notificationTokens/tok_bob_1", { token: "fcm-bob-1", platform: "android" });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps });
    const bobReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_1", env, deps });
    const bobHandle = bobReg.body.targetHandle as string;

    const createMedia = async () => {
      const res = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: "dm_tx_case1",
            originDeviceId: "dev_alice_1",
            mediaCategory: "image",
            mimeType: "image/jpeg",
            encryptedMetadata: makeEncryptedMetadata(),
            plaintextSizeBytes: 1000,
            encryptedSizeBytes: 1024,
            ciphertextSha256: "a".repeat(64),
            plaintextSha256: "b".repeat(64),
            encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
          }),
        }),
        env,
        deps,
      );
      return ((await res.json()) as { mediaId: string }).mediaId;
    };

    // 1. Five consecutive transaction conflicts on /delete -> MUST return 409 and NOT delete B2
    const mConflict = await createMedia();
    fs.injectCommitConflictRemaining = 5;
    const delConflict = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mConflict }),
      }),
      env,
      deps,
    );
    expect(delConflict.status).toBe(409);
    expect(fs.rolledBackTxs).toHaveLength(5);
    expect(b2.deleteCalls).toHaveLength(0);
    expect(fs.getData(`conversations/dm_tx_case1/mediaMessages/${mConflict}`)?.status).toBe("uploading");

    // 2. Repeated /delete while status === "purging" returns 409 (already_purging)
    fs.seed(`conversations/dm_tx_case1/mediaMessages/${mConflict}`, {
      ...fs.getData(`conversations/dm_tx_case1/mediaMessages/${mConflict}`)!,
      status: "purging",
    });
    const dupPurge = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mConflict }),
      }),
      env,
      deps,
    );
    expect(dupPurge.status).toBe(409);

    // 3. Concurrent /complete vs /abort and /delete: completing an aborted/deleted upload fails 409 without sending FCM
    const mAborted = await createMedia();
    const abortRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/abort", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mAborted }),
      }),
      env,
      deps,
    );
    expect(abortRes.status).toBe(200);
    const completeAfterAbort = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mAborted }),
      }),
      env,
      deps,
    );
    expect(completeAfterAbort.status).toBe(409);
    expect(fs.fcmCalls).toHaveLength(0);

    // Aborting an already-available upload fails 409 and does NOT delete B2
    const mAvailable = await createMedia();
    b2.deleteCalls.length = 0;
    const compOk = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mAvailable }),
      }),
      env,
      deps,
    );
    expect(compOk.status).toBe(200);
    expect(fs.fcmCalls).toHaveLength(1);
    fs.fcmCalls.length = 0;
    const abortAvailable = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/abort", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mAvailable }),
      }),
      env,
      deps,
    );
    expect(abortAvailable.status).toBe(409);
    expect(b2.deleteCalls).toHaveLength(0);

    // Complete after /delete fails 409 without sending FCM
    const mDeletedWhileUploading = await createMedia();
    const delWhileUp = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mDeletedWhileUploading }),
      }),
      env,
      deps,
    );
    expect(delWhileUp.status).toBe(200);
    const compAfterDelete = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mDeletedWhileUploading }),
      }),
      env,
      deps,
    );
    expect(compAfterDelete.status).toBe(409);
    expect(fs.fcmCalls).toHaveLength(0);

    // 4. Failure between B2 delete & Firestore finalization -> purge reports purged=false, keeps purge job, cron finalizes cleanly!
    const mHalfFail = await createMedia();
    b2.deleteObjectAllVersions = vi.fn(async ({ objectKey }) => {
      b2.deleteCalls.push(objectKey);
      if (objectKey.includes(mHalfFail) && fs.failNextWritePrefix === null) {
        fs.failNextWritePrefix = `media_purge_jobs/dm_tx_case1:${mHalfFail}`;
      }
      return { deletedVersions: 1, hadObjects: true };
    });
    const delHalf = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_tx_case1", mediaId: mHalfFail }),
      }),
      env,
      deps,
    );
    expect(delHalf.status).toBe(200);
    expect(((await delHalf.json()) as { purged: boolean }).purged).toBe(false);
    expect(fs.getData(`media_purge_jobs/dm_tx_case1:${mHalfFail}`)).not.toBeNull();
    expect(fs.getData(`conversations/dm_tx_case1/mediaMessages/${mHalfFail}`)?.status).toBe("purging");

    // Advance past backoff -> cron recovers & finalizes Firestore
    b2.deleteObjectAllVersions = vi.fn(async ({ objectKey }) => {
      b2.deleteCalls.push(objectKey);
      return { deletedVersions: 1, hadObjects: true };
    });
    const cronRecover = await handleScheduledMediaMaintenance(env, {
      fetchImpl: fs.fetch,
      nowMs: () => nowMs + 120_000,
      b2Override: b2,
    });
    expect(cronRecover.purgeRetriesProcessed).toBe(1);
    expect(fs.getData(`media_purge_jobs/dm_tx_case1:${mHalfFail}`)).toBeNull();
    expect(fs.getData(`conversations/dm_tx_case1/mediaMessages/${mHalfFail}`)?.status).toBe("deleted_by_sender");
  });

  it("hardens multipart uploads against missing/oversized part sizes, incomplete uploads, and failed presigning", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seed("conversations/dm_mp_case1", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps });
    const bobReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_1", env, deps });
    const bobHandle = bobReg.body.targetHandle as string;

    // 1. If presignUploadPart throws after createMultipartUpload, B2 multipart upload MUST be aborted immediately
    (b2.presignUploadPart as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("b2_presign_failed"));
    await expect(
      handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: "dm_mp_case1",
            originDeviceId: "dev_alice_1",
            mediaCategory: "video",
            mimeType: "video/mp4",
            encryptedMetadata: makeEncryptedMetadata(),
            plaintextSizeBytes: 6_000_000,
            encryptedSizeBytes: 6_000_160,
            ciphertextSha256: "a".repeat(64),
            plaintextSha256: "b".repeat(64),
            encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
          }),
        }),
        env,
        deps,
      ),
    ).rejects.toThrow("b2_presign_failed");
    expect(b2.abortCalls).toContain("b2_mp_upload_1");

    // 2. Valid 2-part multipart init (5 MiB + 757,280 bytes = 6,000,160 bytes)
    const mpInit = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_mp_case1",
          originDeviceId: "dev_alice_1",
          mediaCategory: "video",
          mimeType: "video/mp4",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 6_000_000,
          encryptedSizeBytes: 6_000_160,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
        }),
      }),
      env,
      deps,
    );
    expect(mpInit.status).toBe(200);
    const mpMediaId = ((await mpInit.json()) as { mediaId: string }).mediaId;

    // Missing contentLength rejected
    const noLenRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/part-url", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mp_case1", mediaId: mpMediaId, partNumber: 2 }),
      }),
      env,
      deps,
    );
    expect(noLenRes.status).toBe(400);

    // Oversized / wrong final part length rejected
    const wrongFinalLen = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/part-url", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mp_case1", mediaId: mpMediaId, partNumber: 2, contentLength: 5_242_880 }),
      }),
      env,
      deps,
    );
    expect(wrongFinalLen.status).toBe(400);

    // Exact final part size succeeds
    const okFinalLen = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/part-url", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mp_case1", mediaId: mpMediaId, partNumber: 2, contentLength: 6_000_160 - 5_242_880 }),
      }),
      env,
      deps,
    );
    expect(okFinalLen.status).toBe(200);

    // Incomplete upload in B2 (only part 1 uploaded) rejected 400
    (b2.listUploadedParts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { partNumber: 1, eTag: "\"e1\"", size: 5_242_880 },
    ]);
    const incompleteComp = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_mp_case1",
          mediaId: mpMediaId,
          parts: [{ partNumber: 1, eTag: "\"e1\"" }, { partNumber: 2, eTag: "\"e2\"" }],
        }),
      }),
      env,
      deps,
    );
    expect(incompleteComp.status).toBe(400);

    // Actual part size mismatch in B2 triggers abort & purge (409)
    (b2.listUploadedParts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { partNumber: 1, eTag: "\"e1\"", size: 5_242_880 },
      { partNumber: 2, eTag: "\"e2\"", size: 9_999_999 },
    ]);
    const oversizedPartComp = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_mp_case1",
          mediaId: mpMediaId,
          parts: [{ partNumber: 1, eTag: "\"e1\"" }, { partNumber: 2, eTag: "\"e2\"" }],
        }),
      }),
      env,
      deps,
    );
    expect(oversizedPartComp.status).toBe(409);
    expect(fs.getData(`conversations/dm_mp_case1/mediaMessages/${mpMediaId}`)?.status).toBe("aborted");
  });

  it("hardens encryption envelopes, validates claim/grant expiry, enforces fail-closed FCM privacy, and checks memberships", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seedEligibleUser("user_carol_3");
    fs.seedEligibleUser("user_dave_4"); // muted/fail-closed test
    fs.seed("conversations/grp_priv", {
      kind: "group",
      title: "Secret Group",
      memberIds: ["user_alice_1", "user_bob_2", "user_carol_3", "user_dave_4"],
      disappearingAfterSeconds: 0,
    });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);
    const daveToken = await signUserIdToken("user_dave_4", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", fcmTokenHash: "a".repeat(32), env, deps });
    const bobReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_1", env, deps });
    const daveReg = await registerDeviceWithChallenge({ uid: "user_dave_4", token: daveToken, deviceId: "dev_dave_1", env, deps });
    const bobHandle = bobReg.body.targetHandle as string;
    const daveHandle = daveReg.body.targetHandle as string;

    // 1. Prototype pollution key (__proto__) & unknown key & invalid SPKI rejected
    const protoJson = `{"conversationId":"grp_priv","originDeviceId":"dev_alice_1","mediaCategory":"image","mimeType":"image/jpeg","encryptedMetadata":${JSON.stringify(makeEncryptedMetadata())},"plaintextSizeBytes":1000,"encryptedSizeBytes":1024,"ciphertextSha256":"${"a".repeat(64)}","plaintextSha256":"${"b".repeat(64)}","encryption":{"version":"cadux-media-e2ee-v1","payloadCipher":"AES-256-GCM-CHUNKED-V1","keyWrapAlg":"ECDH-P256-HKDF-SHA256-AES256GCM","baseNonceB64":"${bytesToBase64(new Uint8Array(12).fill(3))}","wrappedKeys":{"__proto__":{"keyVersion":1,"ephemeralPubB64":"${validEcdhPubSpkiB64}","wrappedFekB64":"${bytesToBase64(new Uint8Array(48).fill(9))}"},"${bobHandle}":{"keyVersion":1,"ephemeralPubB64":"${validEcdhPubSpkiB64}","wrappedFekB64":"${bytesToBase64(new Uint8Array(48).fill(9))}"},"${daveHandle}":{"keyVersion":1,"ephemeralPubB64":"${validEcdhPubSpkiB64}","wrappedFekB64":"${bytesToBase64(new Uint8Array(48).fill(9))}"}}}}`;
    const protoRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: protoJson,
      }),
      env,
      deps,
    );
    expect(protoRes.status).toBe(400);

    const badSpkiRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_priv",
          originDeviceId: "dev_alice_1",
          mediaCategory: "image",
          mimeType: "image/jpeg",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 1000,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: makeEncryptionEnvelope(
            [{ handle: bobHandle, keyVersion: 1 }, { handle: daveHandle, keyVersion: 1 }],
            bytesToBase64(new Uint8Array(91).fill(7)), // Invalid P-256 SPKI
          ),
        }),
      }),
      env,
      deps,
    );
    expect(badSpkiRes.status).toBe(400);

    // Reject plaintext fileName and negative duration
    const badFileNameRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_priv",
          originDeviceId: "dev_alice_1",
          mediaCategory: "image",
          mimeType: "image/jpeg",
          fileName: "secret-tax-return.pdf",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 1000,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: makeEncryptionEnvelope([{ handle: bobHandle }, { handle: daveHandle }]),
        }),
      }),
      env,
      deps,
    );
    expect(badFileNameRes.status).toBe(400);

    // 2. Valid init -> Carol gets pending_key (0 devices)
    const initRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_priv",
          originDeviceId: "dev_alice_1",
          mediaCategory: "image",
          mimeType: "image/jpeg",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 1000,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: makeEncryptionEnvelope([{ handle: bobHandle }, { handle: daveHandle }]),
        }),
      }),
      env,
      deps,
    );
    expect(initRes.status).toBe(200);
    const mediaId = ((await initRes.json()) as { mediaId: string }).mediaId;

    // 3. Before /upload/complete:
    // - Carol is removed from conversation -> must NOT receive FCM
    // - Bob has showMessagePreview: false -> generic wakeup only (no Secret Group title or chat link)
    // - Dave's user_settings lookup fails -> fail CLOSED (must NOT receive FCM!)
    // - Alice's origin token is excluded
    fs.seed("conversations/grp_priv", {
      kind: "group",
      title: "Secret Group",
      memberIds: ["user_alice_1", "user_bob_2", "user_dave_4"],
      disappearingAfterSeconds: 0,
    });
    fs.seed("users/user_alice_1/notificationTokens/" + "a".repeat(32), { token: "fcm-alice-origin", platform: "android" });
    fs.seed("users/user_bob_2/notificationTokens/tok_bob", { token: "fcm-bob-ok", platform: "web" });
    fs.seed("user_settings/user_bob_2", { notificationsEnabled: true, showMessagePreview: false });
    fs.seed("users/user_carol_3/notificationTokens/tok_carol", { token: "fcm-carol-removed", platform: "android" });
    fs.seed("users/user_dave_4/notificationTokens/tok_dave", { token: "fcm-dave-failclosed", platform: "android" });
    fs.failGetPrefix = "user_settings/user_dave_4";

    const compRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_priv", mediaId }),
      }),
      env,
      deps,
    );
    expect(compRes.status).toBe(200);
    expect(fs.fcmCalls.map((c) => c.token)).toEqual(["fcm-bob-ok"]);
    expect(fs.fcmCalls[0].data.conversationTitle).toBe("Cadux");
    expect(fs.fcmCalls[0].data.mediaCategory).toBe("attachment");
    expect((fs.fcmCalls[0].webpush?.fcm_options as { link?: string })?.link).toBe("/app");

    // 4. grant-device-key validates keyVersion & SPKI, and rejects expired media
    fs.failGetPrefix = null;
    const carolToken = await signUserIdToken("user_carol_3", nowSec);
    fs.seed("conversations/grp_priv", {
      kind: "group",
      title: "Secret Group",
      memberIds: ["user_alice_1", "user_bob_2", "user_carol_3", "user_dave_4"],
      disappearingAfterSeconds: 0,
    });
    const carolReg = await registerDeviceWithChallenge({ uid: "user_carol_3", token: carolToken, deviceId: "dev_carol_1", env, deps });
    const carolHandle = carolReg.body.targetHandle as string;

    // Sender discovers pending grant via opaque targetHandle
    const pendingRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/pending-grants", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_priv", mediaId }),
      }),
      env,
      deps,
    );
    expect(pendingRes.status).toBe(200);
    expect(((await pendingRes.json()) as { pendingGrants: Array<Record<string, unknown>> }).pendingGrants[0].targetHandle).toBe(carolHandle);

    // Expired media rejected on claim-device and grant-device-key (410)
    const pastDeps = { ...deps, nowMs: () => nowMs + 8 * 86_400_000 };
    const pastAliceToken = await signUserIdToken("user_alice_1", nowSec + 8 * 86_400);
    const expiredGrant = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/grant-device-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${pastAliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_priv",
          mediaId,
          targetUid: "user_carol_3",
          targetHandle: carolHandle,
          wrappedKey: { keyVersion: 1, ephemeralPubB64: validEcdhPubSpkiB64, wrappedFekB64: bytesToBase64(new Uint8Array(48).fill(5)) },
        }),
      }),
      env,
      pastDeps,
    );
    expect(expiredGrant.status).toBe(410);
  });

  it("paginates cron maintenance beyond 100 items without starvation, quarantines malformed records, bounds Phase 4, and paginates unregister", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();
    const env = makeEnv();

    // 1. Seed 110 expired records + 3 malformed records + 55 failing expiry records
    for (let i = 0; i < 110; i += 1) {
      const mId = `med_ok_${String(i).padStart(4, "0")}`;
      const expIso = new Date(nowMs - 1_000_000 + i * 1000).toISOString();
      fs.seed(`conversations/dm_bulk_case/mediaMessages/${mId}`, {
        mediaId: mId, conversationId: "dm_bulk_case", senderId: "user_a",
        pendingDeviceCount: 1, status: "available", expiresAt: expIso,
      });
      fs.seed(`media_expiry_queue/dm_bulk_case:${mId}`, {
        mediaId: mId, conversationId: "dm_bulk_case", b2ObjectKey: `tmp/dm_bulk_case/${mId}.bin`, expiresAt: expIso,
      });
    }
    for (let m = 0; m < 3; m += 1) {
      fs.seed(`media_expiry_queue/bad_${m}`, {
        mediaId: "", conversationId: "", expiresAt: new Date(nowMs - 2_000_000).toISOString(),
      });
    }

    // Also make first 30 valid items fail B2 delete on run 1 so we verify Phase 3 advances past failures to later items!
    let failFirstBatch = true;
    b2.deleteObjectAllVersions = vi.fn(async ({ objectKey }) => {
      if (failFirstBatch && objectKey.includes("med_ok_000")) {
        throw new Error("b2_transient_fail");
      }
      b2.deleteCalls.push(objectKey);
      return { deletedVersions: 1, hadObjects: true };
    });

    // Run 3 cron sweeps to drain all 110 items (50 max per phase per sweep)
    const run1 = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => nowMs, b2Override: b2 });
    expect(run1.quarantinedCount).toBe(3);
    expect(run1.expiredProcessed).toBe(50);

    const run2 = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => nowMs + 10_000, b2Override: b2 });
    expect(run2.expiredProcessed).toBe(50);

    const run3 = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => nowMs + 20_000, b2Override: b2 });
    expect(run3.expiredProcessed).toBe(10); // Last 10 reached cleanly!

    // Now B2 recovers; Phase 1 retries the 10 med_ok_000x items that were moved to media_purge_jobs
    failFirstBatch = false;
    const run4 = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => nowMs + 120_000, b2Override: b2 });
    expect(run4.purgeRetriesProcessed).toBe(10);
    expect(fs.getData("conversations/dm_bulk_case/mediaMessages/med_ok_0109")?.status).toBe("expired");
    expect(fs.getData("conversations/dm_bulk_case/mediaMessages/med_ok_0005")?.status).toBe("expired");

    // 2. Bounded Phase 4 sweep across 30 active expiry records (25 per run + pageToken wrapping) + account deletion Phase 5
    for (let a = 0; a < 30; a += 1) {
      const mId = `med_act_${String(a).padStart(4, "0")}`;
      const futureIso = new Date(nowMs + 86_400_000).toISOString();
      fs.seed(`conversations/dm_act_case1/mediaMessages/${mId}`, {
        mediaId: mId, conversationId: "dm_act_case1", senderId: "user_a",
        pendingDeviceCount: 1, status: "available", expiresAt: futureIso,
      });
      fs.seed(`media_expiry_queue/dm_act_case1:${mId}`, {
        mediaId: mId, conversationId: "dm_act_case1", b2ObjectKey: `tmp/dm_act_case1/${mId}.bin`, expiresAt: futureIso,
      });
    }
    fs.seed("account_deletion_jobs/user_del_01", { status: "processing" });
    fs.seed("users/user_del_01/devices/dev_del_1", { deviceId: "dev_del_1", targetHandle: "tgt_del_1", status: "active" });
    fs.seed("media_target_handles/tgt_del_1", { uid: "user_del_01", deviceId: "dev_del_1" });
    fs.seed("users/user_del_01/mediaRecovery/current", { uid: "user_del_01" });

    const sweepA = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => nowMs + 200_000, b2Override: b2 });
    expect(sweepA.accountDeletionsProcessed).toBe(1);
    expect(fs.getData("users/user_del_01/devices/dev_del_1")?.status).toBe("revoked");
    expect(fs.getData("media_target_handles/tgt_del_1")).toBeNull();
    expect(fs.getData("users/user_del_01/mediaRecovery/current")).toBeNull();
    expect(fs.getData("media_cron_checkpoints/maintenance")?.phase4PageToken).toBeTruthy();

    // 3. Unregister paginates across >55 conversations
    fs.seedEligibleUser("user_unreg_many");
    fs.seed("users/user_unreg_many/devices/dev_many_1", { deviceId: "dev_many_1", status: "active" });
    for (let c = 0; c < 55; c += 1) {
      const cId = `conv_many_${String(c).padStart(3, "0")}`;
      fs.seed(`conversations/${cId}`, { kind: "direct", memberIds: ["user_unreg_many", "user_peer"] });
      fs.seed(`conversations/${cId}/mediaMessages/med_m_${String(c).padStart(3, "0")}`, {
        mediaId: `med_m_${String(c).padStart(3, "0")}`,
        conversationId: cId,
        status: "available",
        pendingDeviceCount: 2,
      });
      fs.seed(`media_internal_state/${cId}:med_m_${String(c).padStart(3, "0")}`, {
        b2ObjectKey: `tmp/${cId}/med_m_${String(c).padStart(3, "0")}.bin`,
      });
      fs.seed(`conversations/${cId}/mediaMessages/med_m_${String(c).padStart(3, "0")}/deviceDeliveries/user_unreg_many:dev_many_1`, {
        uid: "user_unreg_many", deviceId: "dev_many_1", status: "pending",
      });
    }
    const unregToken = await signUserIdToken("user_unreg_many", nowSec);
    const unregRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/unregister", {
        method: "POST",
        headers: { Authorization: `Bearer ${unregToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: "dev_many_1" }),
      }),
      env,
      { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 },
    );
    expect(unregRes.status).toBe(200);
    expect(((await unregRes.json()) as { prunedDeliveries: number }).prunedDeliveries).toBe(55);
  });

  it("enforces rate limiting and reports phaseErrors cleanly without swallowing failures", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    fs.seedEligibleUser("user_rl_1");
    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: makeMockB2() };
    const token = await signUserIdToken("user_rl_1", nowSec);

    // Exhaust /api/devices/challenge limit (20 / 60s)
    for (let i = 0; i < 20; i += 1) {
      const ok = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/devices/challenge", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ action: "device_register", deviceId: "dev_rl_001" }),
        }),
        env,
        deps,
      );
      expect(ok.status).toBe(200);
    }
    const blocked = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/challenge", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "device_register", deviceId: "dev_rl_001" }),
      }),
      env,
      deps,
    );
    expect(blocked.status).toBe(429);

    // Cron phase 4 list failure is surfaced in phaseErrors instead of silently returning []
    fs.failListCollection = "media_expiry_queue";
    const errCron = await handleScheduledMediaMaintenance(env, {
      fetchImpl: fs.fetch,
      nowMs: () => nowMs,
      b2Override: makeMockB2(),
    });
    expect(errCron.phaseErrors.some((e) => e.startsWith("phase4:"))).toBe(true);
  });

  it("supports end-to-end recovery claim, grant-device-key authorization, muted/memberState fail-closed FCM, and ack purge", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_rec");
    fs.seedEligibleUser("user_carol_0");
    fs.seed("conversations/grp_rec_case", {
      kind: "group",
      title: "Recovery Group",
      memberIds: ["user_alice_1", "user_bob_rec", "user_carol_0"],
      disappearingAfterSeconds: 0,
    });
    fs.seed("conversations/grp_rec_case/memberState/user_bob_rec", { muted: true });
    fs.seed("users/user_bob_rec/notificationTokens/tok_bob_rec", { token: "fcm-bob-muted", platform: "android" });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_rec", nowSec);
    const carolToken = await signUserIdToken("user_carol_0", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps });
    const bobSeedDev = await registerDeviceWithChallenge({ uid: "user_bob_rec", token: bobToken, deviceId: "dev_bob_old", env, deps });
    // Register recovery key while dev_bob_old is active, then revoke dev_bob_old so Bob has 0 active devices
    const recMat = await generateDeviceKeyMaterial();
    const recChallenge = await requestChallenge({ token: bobToken, action: "recovery_register", env, deps });
    const recSig = await signPayload(
      bobSeedDev.ik.privateKey,
      `cadux-recovery-key-v2:user_bob_rec:1:${recMat.publicKeySpkiB64}:${recChallenge}`,
    );
    const recReg = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/recovery-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          authorizingDeviceId: "dev_bob_old",
          recoveryPublicKeySpkiB64: recMat.publicKeySpkiB64,
          identityKeySpkiB64: bobSeedDev.identityKeySpkiB64,
          keySignatureB64: recSig,
          keyVersion: 1,
          challenge: recChallenge,
        }),
      }),
      env,
      deps,
    );
    expect(recReg.status).toBe(200);

    // Revoke dev_bob_old and verify revoked device cannot re-register
    fs.seed("users/user_bob_rec/devices/dev_bob_old", {
      ...fs.getData("users/user_bob_rec/devices/dev_bob_old")!,
      status: "revoked",
    });
    const revAttempt = await registerDeviceWithChallenge({
      uid: "user_bob_rec",
      token: bobToken,
      deviceId: "dev_bob_old",
      keyVersion: 2,
      ik: bobSeedDev.ik,
      identityKeySpkiB64: bobSeedDev.identityKeySpkiB64,
      env,
      deps,
    });
    expect(revAttempt.res.status).toBe(403);

    // Alice initializes media -> Bob gets __recovery__ pending, Carol gets __awaiting_key__ pending_key
    const initRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_rec_case",
          originDeviceId: "dev_alice_1",
          mediaCategory: "document",
          mimeType: "application/pdf",
          encryptedMetadata: makeEncryptedMetadata(),
          plaintextSizeBytes: 1000,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: makeEncryptionEnvelope([{ handle: "rec:user_bob_rec", keyVersion: 1 }]),
        }),
      }),
      env,
      deps,
    );
    expect(initRes.status).toBe(200);
    const mediaId = ((await initRes.json()) as { mediaId: string }).mediaId;

    // Complete -> muted Bob gets NO FCM
    const compRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_rec_case", mediaId }),
      }),
      env,
      deps,
    );
    expect(compRes.status).toBe(200);
    expect(fs.fcmCalls).toHaveLength(0);

    // Bob registers new device, claims via recovery key, downloads & acks -> Carol still pending_key so NO B2 delete yet
    await registerDeviceWithChallenge({ uid: "user_bob_rec", token: bobToken, deviceId: "dev_bob_new", env, deps });
    const claimRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/claim-device", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_rec_case", mediaId, deviceId: "dev_bob_new" }),
      }),
      env,
      deps,
    );
    expect(claimRes.status).toBe(200);

    const bobDl = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_rec_case", mediaId, deviceId: "dev_bob_new" }),
      }),
      env,
      deps,
    );
    expect(bobDl.status).toBe(200);

    const bobAck = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/ack", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_rec_case", mediaId, deviceId: "dev_bob_new" }),
      }),
      env,
      deps,
    );
    expect(bobAck.status).toBe(200);
    expect(b2.deleteCalls).toHaveLength(0);

    // Post-ack download MUST STILL succeed while within 7-day retention!
    const postAckDl = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_rec_case", mediaId, deviceId: "dev_bob_new" }),
      }),
      env,
      deps,
    );
    expect(postAckDl.status).toBe(200);

    // Carol registers device; Bob (non-sender) cannot call grant-device-key (403); invalid keyVersion rejected (400); Alice grants -> Carol acks -> media STILL retained in B2 until 7-day expiry or sender delete!
    const carolReg = await registerDeviceWithChallenge({ uid: "user_carol_0", token: carolToken, deviceId: "dev_carol_1", env, deps });
    const carolHandle = carolReg.body.targetHandle as string;

    const bobGrantForbidden = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/grant-device-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_rec_case",
          mediaId,
          targetUid: "user_carol_0",
          targetHandle: carolHandle,
          wrappedKey: { keyVersion: 1, ephemeralPubB64: validEcdhPubSpkiB64, wrappedFekB64: bytesToBase64(new Uint8Array(48).fill(5)) },
        }),
      }),
      env,
      deps,
    );
    expect(bobGrantForbidden.status).toBe(403);

    const wrongVersionGrant = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/grant-device-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_rec_case",
          mediaId,
          targetUid: "user_carol_0",
          targetHandle: carolHandle,
          wrappedKey: { keyVersion: 99, ephemeralPubB64: validEcdhPubSpkiB64, wrappedFekB64: bytesToBase64(new Uint8Array(48).fill(5)) },
        }),
      }),
      env,
      deps,
    );
    expect(wrongVersionGrant.status).toBe(400);

    const okGrant = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/grant-device-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_rec_case",
          mediaId,
          targetUid: "user_carol_0",
          targetHandle: carolHandle,
          wrappedKey: { keyVersion: 1, ephemeralPubB64: validEcdhPubSpkiB64, wrappedFekB64: bytesToBase64(new Uint8Array(48).fill(5)) },
        }),
      }),
      env,
      deps,
    );
    expect(okGrant.status).toBe(200);

    const carolAck = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/ack", {
        method: "POST",
        headers: { Authorization: `Bearer ${carolToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_rec_case", mediaId, deviceId: "dev_carol_1" }),
      }),
      env,
      deps,
    );
    expect(carolAck.status).toBe(200);
    expect(((await carolAck.json()) as { purged: boolean }).purged).toBe(false);
    expect(b2.deleteCalls).toHaveLength(0);
    expect(fs.getData(`conversations/grp_rec_case/mediaMessages/${mediaId}`)?.status).toBe("available");
    expect(fs.getData(`conversations/grp_rec_case/mediaMessages/${mediaId}`)?.pendingDeviceCount).toBe(0);
  });

  it("prevents Cron abandonment cleanup vs upload-completion races, enforces expiry/download races, and requires AES256 SSE-B2", async () => {
    let clockMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(clockMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seed("conversations/dm_race_case", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });
    fs.seed("user_settings/user_bob_2", { notificationsEnabled: true, showMessagePreview: true });
    fs.seed("conversations/dm_race_case/memberState/user_bob_2", { muted: false, locked: false });
    fs.seed("users/user_bob_2/notificationTokens/tok_bob", { token: "fcm-bob-race", platform: "android" });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => clockMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps });
    const bobReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_1", env, deps });
    const bobHandle = bobReg.body.targetHandle as string;

    const initUpload = async (sizeBytes = 1024) => {
      const res = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: "dm_race_case",
            originDeviceId: "dev_alice_1",
            mediaCategory: "image",
            mimeType: "image/jpeg",
            plaintextSizeBytes: 900,
            encryptedSizeBytes: sizeBytes,
            ciphertextSha256: "a".repeat(64),
            plaintextSha256: "b".repeat(64),
            encryptedMetadata: makeEncryptedMetadata(),
            encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
          }),
        }),
        env,
        deps,
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { mediaId: string }).mediaId;
    };

    // 1. Cron claims abandoned upload BEFORE /upload/complete -> completion fails (409/410) with zero FCM!
    const mCronFirst = await initUpload(1024);
    clockMs += 86_405_000; // Past 24h abandonAt
    const cronClaimSweep = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => clockMs, b2Override: b2 });
    expect(cronClaimSweep.abandonedUploadsProcessed).toBe(1);
    expect(fs.getData(`conversations/dm_race_case/mediaMessages/${mCronFirst}`)?.status).toBe("aborted");

    const aliceAfter24h = await signUserIdToken("user_alice_1", Math.floor(clockMs / 1000));
    const lateCompleteRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceAfter24h}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_race_case", mediaId: mCronFirst }),
      }),
      env,
      deps,
    );
    expect([409, 410]).toContain(lateCompleteRes.status);
    expect(fs.fcmCalls).toHaveLength(0);
    expect(fs.getData(`conversations/dm_race_case/mediaMessages/${mCronFirst}`)?.status).toBe("aborted");

    // 2. Upload completion commits BEFORE Cron claim commits (e.g. isolate clock skew right around abandonAt) -> Cron must NOT delete B2!
    clockMs = Date.parse("2026-12-22T12:00:00.000Z");
    const mCompleteFirst = await initUpload(1024);
    const deleteCountBefore = b2.deleteCalls.length;
    clockMs += 86_405_000; // Cron isolate is just past abandonAt (+24h 5s)
    const completeIsolateClockMs = clockMs - 30_000; // Completion isolate is still within 24h window (-25s before abandonAt)
    const aliceRace2Token = await signUserIdToken("user_alice_1", Math.floor(completeIsolateClockMs / 1000));

    fs.onBeforeTxCommitOnce = async () => {
      // Simulate a concurrent /upload/complete committing "available" right before Cron's claimMediaForPurge commits!
      const comp = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceRace2Token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "dm_race_case", mediaId: mCompleteFirst }),
        }),
        env,
        { ...deps, nowMs: () => completeIsolateClockMs },
      );
      expect(comp.status).toBe(200);
    };

    const cronAfterComplete = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => clockMs, b2Override: b2 });
    expect(cronAfterComplete.phaseErrors).toEqual([]);
    expect(b2.deleteCalls).toHaveLength(deleteCountBefore); // Never deleted completed B2 object!
    expect(fs.getData(`conversations/dm_race_case/mediaMessages/${mCompleteFirst}`)?.status).toBe("available");
    expect(fs.getData(`media_upload_timeouts/dm_race_case:${mCompleteFirst}`)).toBeNull();
    expect(fs.fcmCalls).toHaveLength(1);

    // 3. Concurrent Cron abandonment vs /upload/complete at abandonAt -> completion rejects 410 (no FCM), Cron purges cleanly once
    clockMs = Date.parse("2026-12-22T12:00:00.000Z");
    const mConcurrent = await initUpload(1024);
    clockMs += 86_405_000;
    const aliceRace3Token = await signUserIdToken("user_alice_1", Math.floor(clockMs / 1000));
    const fcmBefore = fs.fcmCalls.length;
    const delBeforeRace = b2.deleteCalls.length;
    const [raceComplete, raceCron] = await Promise.all([
      handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceRace3Token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "dm_race_case", mediaId: mConcurrent }),
        }),
        env,
        deps,
      ),
      handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => clockMs, b2Override: b2 }),
    ]);
    expect([409, 410]).toContain(raceComplete.status);
    expect(fs.fcmCalls).toHaveLength(fcmBefore);
    expect(raceCron.abandonedUploadsProcessed).toBeGreaterThanOrEqual(1);
    expect(b2.deleteCalls.slice(delBeforeRace).filter((k) => k.includes(mConcurrent))).toHaveLength(1);
    expect(fs.getData(`conversations/dm_race_case/mediaMessages/${mConcurrent}`)?.status).toBe("aborted");

    // 4. Expiry cleanup vs download & completion races
    clockMs = Date.parse("2026-12-22T12:00:00.000Z");
    const mExpiryPending = await initUpload(1024);
    const mExpiryAvailable = await initUpload(1024);
    const compAvail = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_race_case", mediaId: mExpiryAvailable }),
      }),
      env,
      deps,
    );
    expect(compAvail.status).toBe(200);

    clockMs += 604_805_000; // Past 7-day retention
    const aliceAfter7d = await signUserIdToken("user_alice_1", Math.floor(clockMs / 1000));
    const bobAfter7d = await signUserIdToken("user_bob_2", Math.floor(clockMs / 1000));
    const [dlAfterExpiry, compAfterExpiry, expiryCron] = await Promise.all([
      handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
          method: "POST",
          headers: { Authorization: `Bearer ${bobAfter7d}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "dm_race_case", mediaId: mExpiryAvailable, deviceId: "dev_bob_1" }),
        }),
        env,
        deps,
      ),
      handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceAfter7d}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "dm_race_case", mediaId: mExpiryPending }),
        }),
        env,
        deps,
      ),
      handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => clockMs, b2Override: b2 }),
    ]);
    expect(dlAfterExpiry.status).toBe(410);
    expect([409, 410]).toContain(compAfterExpiry.status);
    expect(expiryCron.expiredProcessed).toBeGreaterThanOrEqual(1);
    expect(fs.getData(`conversations/dm_race_case/mediaMessages/${mExpiryAvailable}`)?.status).toBe("expired");
    expect(fs.getData(`conversations/dm_race_case/mediaMessages/${mExpiryPending}`)?.status).toBe("aborted");

    // 5. Strict Backblaze SSE-B2 check: null serverSideEncryption MUST be rejected & aborted safely
    clockMs = Date.parse("2026-12-22T12:00:00.000Z");
    const mNoSse = await initUpload(1024);
    const origHead = b2.headObject;
    b2.headObject = vi.fn(async () => ({
      exists: true,
      contentLength: 1024,
      eTag: "\"etag-nosse\"",
      versionId: "4_v_nosse",
      serverSideEncryption: null,
    }));
    const noSseRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_race_case", mediaId: mNoSse }),
      }),
      env,
      deps,
    );
    b2.headObject = origHead;
    expect(noSseRes.status).toBe(409);
    expect(fs.getData(`conversations/dm_race_case/mediaMessages/${mNoSse}`)?.status).toBe("aborted");
  });

  it("clears wrapped keys from ALL delivery records including standby __recovery__ targets when media is purged", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seed("conversations/dm_standby_purge", {
      kind: "direct",
      memberIds: ["user_alice_1", "user_bob_2"],
      disappearingAfterSeconds: 0,
    });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps });
    const bobActiveReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_active", env, deps });
    const bobRecChallenge = await requestChallenge({ token: bobToken, action: "recovery_register", env, deps });
    const recMat = await generateDeviceKeyMaterial();
    const recSig = await signPayload(
      bobActiveReg.ik.privateKey,
      `cadux-recovery-key-v2:user_bob_2:1:${recMat.publicKeySpkiB64}:${bobRecChallenge}`,
    );
    const recRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/recovery-key", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          authorizingDeviceId: "dev_bob_active",
          recoveryPublicKeySpkiB64: recMat.publicKeySpkiB64,
          identityKeySpkiB64: bobActiveReg.identityKeySpkiB64,
          keySignatureB64: recSig,
          keyVersion: 1,
          challenge: bobRecChallenge,
        }),
      }),
      env,
      deps,
    );
    expect(recRes.status).toBe(200);

    const targetsRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/targets", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_standby_purge", originDeviceId: "dev_alice_1" }),
      }),
      env,
      deps,
    );
    const targetsBody = (await targetsRes.json()) as {
      targetDevices: Array<{ targetHandle: string; keyVersion: number }>;
      recoveryTargets: Array<{ targetHandle: string; keyVersion: number }>;
    };
    expect(targetsBody.targetDevices).toHaveLength(1);
    expect(targetsBody.recoveryTargets).toHaveLength(1);

    const initRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_standby_purge",
          originDeviceId: "dev_alice_1",
          mediaCategory: "image",
          mimeType: "image/png",
          plaintextSizeBytes: 800,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryptedMetadata: makeEncryptedMetadata(),
          encryption: makeEncryptionEnvelope([
            { handle: targetsBody.targetDevices[0].targetHandle, keyVersion: 1 },
            { handle: targetsBody.recoveryTargets[0].targetHandle, keyVersion: 1 },
          ]),
        }),
      }),
      env,
      deps,
    );
    expect(initRes.status).toBe(200);
    const { mediaId } = (await initRes.json()) as { mediaId: string };

    expect(fs.getData(`conversations/dm_standby_purge/mediaMessages/${mediaId}/deviceDeliveries/user_bob_2:__recovery__`)?.status).toBe("standby");
    expect(fs.getData(`conversations/dm_standby_purge/mediaMessages/${mediaId}/deviceDeliveries/user_bob_2:__recovery__`)?.wrappedKey).not.toBeNull();

    const compRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_standby_purge", mediaId }),
      }),
      env,
      deps,
    );
    expect(compRes.status).toBe(200);

    // Bob's active device ACKs -> pendingDeviceCount reaches 0, but media stays available & standby __recovery__ stays ready during 7-day retention!
    const ackRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/ack", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_standby_purge", mediaId, deviceId: "dev_bob_active" }),
      }),
      env,
      deps,
    );
    expect(ackRes.status).toBe(200);
    expect(((await ackRes.json()) as { purged: boolean }).purged).toBe(false);
    expect(fs.getData(`conversations/dm_standby_purge/mediaMessages/${mediaId}`)?.status).toBe("available");
    expect(fs.getData(`conversations/dm_standby_purge/mediaMessages/${mediaId}/deviceDeliveries/user_bob_2:__recovery__`)?.status).toBe("standby");

    // When sender deletes (or 7-day expiry cron purges), BOTH active AND standby __recovery__ delivery records MUST have wrappedKey cleared to null!
    const delRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_standby_purge", mediaId }),
      }),
      env,
      deps,
    );
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { purged: boolean }).purged).toBe(true);

    expect(fs.getData(`conversations/dm_standby_purge/mediaMessages/${mediaId}`)?.status).toBe("deleted_by_sender");
    const activeAfter = fs.getData(`conversations/dm_standby_purge/mediaMessages/${mediaId}/deviceDeliveries/user_bob_2:dev_bob_active`);
    const standbyAfter = fs.getData(`conversations/dm_standby_purge/mediaMessages/${mediaId}/deviceDeliveries/user_bob_2:__recovery__`);
    expect(activeAfter?.status).toBe("acked");
    expect(activeAfter?.wrappedKey).toBeNull();
    expect(standbyAfter?.status).toBe("deleted_by_sender");
    expect(standbyAfter?.prunedReason).toBe("standby_cleared_deleted_by_sender");
    expect(standbyAfter?.wrappedKey).toBeNull();
  });

  it("closes handleUploadInit transactional races on membership removal, origin revocation, and target changes while aborting B2 multipart", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seed("conversations/dm_init_race", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps });
    const bobReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_1", env, deps });
    const bobHandle = bobReg.body.targetHandle as string;

    const sendMultipartInit = () =>
      handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
          method: "POST",
          headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: "dm_init_race",
            originDeviceId: "dev_alice_1",
            mediaCategory: "video",
            mimeType: "video/mp4",
            plaintextSizeBytes: 6_000_000,
            encryptedSizeBytes: 6_100_000, // > 5 MiB -> multipart upload
            ciphertextSha256: "a".repeat(64),
            plaintextSha256: "b".repeat(64),
            encryptedMetadata: makeEncryptedMetadata(),
            encryption: makeEncryptionEnvelope([{ handle: bobHandle, keyVersion: 1 }]),
          }),
        }),
        env,
        deps,
      );

    // 1. Sender removed from conversation AFTER tx read & BEFORE tx commit -> aborted multipart + 403 + zero orphaned media!
    fs.onBeforeTxCommitOnce = () => {
      fs.seed("conversations/dm_init_race", { kind: "direct", memberIds: ["user_bob_2"], disappearingAfterSeconds: 0 });
    };
    const abortCountBefore = b2.abortCalls.length;
    const removedRes = await sendMultipartInit();
    expect(removedRes.status).toBe(403);
    expect(b2.abortCalls.length).toBe(abortCountBefore + 1);

    // Restore membership; test 2: peer member removed mid-init -> 409 targets_changed_during_init + multipart aborted
    fs.seed("conversations/dm_init_race", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });
    fs.seed("conversations/dm_init_race", { kind: "group", memberIds: ["user_alice_1", "user_bob_2", "user_carol_x"], disappearingAfterSeconds: 0 });
    fs.seedEligibleUser("user_carol_x");
    const carolReg = await registerDeviceWithChallenge({ uid: "user_carol_x", token: await signUserIdToken("user_carol_x", nowSec), deviceId: "dev_carol_x", env, deps });
    const carolHandle = carolReg.body.targetHandle as string;

    fs.onBeforeTxCommitOnce = () => {
      fs.seed("conversations/dm_init_race", { kind: "group", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });
    };
    const abortBeforePeer = b2.abortCalls.length;
    const peerRemovedRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_init_race",
          originDeviceId: "dev_alice_1",
          mediaCategory: "video",
          mimeType: "video/mp4",
          plaintextSizeBytes: 6_000_000,
          encryptedSizeBytes: 6_100_000,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryptedMetadata: makeEncryptedMetadata(),
          encryption: makeEncryptionEnvelope([
            { handle: bobHandle, keyVersion: 1 },
            { handle: carolHandle, keyVersion: 1 },
          ]),
        }),
      }),
      env,
      deps,
    );
    expect(peerRemovedRes.status).toBe(409);
    expect(((await peerRemovedRes.json()) as { code: string }).code).toBe("targets_changed_during_init");
    expect(b2.abortCalls.length).toBe(abortBeforePeer + 1);

    // 3. Origin device revoked mid-init -> 403 + multipart aborted
    fs.seed("conversations/dm_init_race", { kind: "direct", memberIds: ["user_alice_1", "user_bob_2"], disappearingAfterSeconds: 0 });
    fs.onBeforeTxCommitOnce = () => {
      const originData = fs.getData("users/user_alice_1/devices/dev_alice_1")!;
      fs.seed("users/user_alice_1/devices/dev_alice_1", { ...originData, status: "revoked" });
    };
    const abortBeforeOrigin = b2.abortCalls.length;
    const originRevokedRes = await sendMultipartInit();
    expect(originRevokedRes.status).toBe(403);
    expect(b2.abortCalls.length).toBe(abortBeforeOrigin + 1);
  });

  it("enforces peer-verifiable device certificates across registration, /targets, and /pending-grants while rejecting tampering or wrong keys", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_1");
    fs.seedEligibleUser("user_bob_2");
    fs.seedEligibleUser("user_carol_3");
    fs.seed("conversations/grp_cert_case", {
      kind: "group",
      memberIds: ["user_alice_1", "user_bob_2", "user_carol_3"],
      disappearingAfterSeconds: 0,
    });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_1", nowSec);
    const bobToken = await signUserIdToken("user_bob_2", nowSec);
    const carolToken = await signUserIdToken("user_carol_3", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_1", token: aliceToken, deviceId: "dev_alice_1", env, deps });
    const bobReg = await registerDeviceWithChallenge({ uid: "user_bob_2", token: bobToken, deviceId: "dev_bob_1", env, deps });

    // 1. Standalone peer certificate negative validations
    const bobCert = bobReg.peerCertificate;
    expect(await verifyPeerDeviceCertificate({ certificate: bobCert, identityKeySpkiB64: bobReg.identityKeySpkiB64 })).toBe(true);
    expect(await verifyPeerDeviceCertificate({
      certificate: { ...bobCert, uid: "user_evil_9" },
      identityKeySpkiB64: bobReg.identityKeySpkiB64,
    })).toBe(false);
    expect(await verifyPeerDeviceCertificate({
      certificate: { ...bobCert, targetHandle: "tgt_000000000000000000000000" },
      identityKeySpkiB64: bobReg.identityKeySpkiB64,
    })).toBe(false);
    expect(await verifyPeerDeviceCertificate({
      certificate: { ...bobCert, keyVersion: 99 },
      identityKeySpkiB64: bobReg.identityKeySpkiB64,
    })).toBe(false);
    const otherMat = await generateDeviceKeyMaterial();
    expect(await verifyPeerDeviceCertificate({
      certificate: bobCert,
      identityKeySpkiB64: otherMat.identityKeySpkiB64,
    })).toBe(false);

    // 2. Register endpoint rejects missing or forged peerCertificate even when challenge signature is valid
    const badCh = await requestChallengeFull({ token: carolToken, action: "device_register", deviceId: "dev_carol_bad", env, deps });
    const carolMat = await generateDeviceKeyMaterial();
    const validRegSig = await signPayload(
      carolMat.ik.privateKey,
      `cadux-device-key-v2:user_carol_3:dev_carol_bad:1:${carolMat.publicKeySpkiB64}:${carolMat.identityKeySpkiB64}:${badCh.challenge}`,
    );
    const forgedCert = await buildSignedPeerCertificate({
      uid: "user_carol_3",
      targetHandle: badCh.targetHandle!,
      identityKeySpkiB64: carolMat.identityKeySpkiB64,
      publicKeySpkiB64: carolMat.publicKeySpkiB64,
      keyVersion: 1,
      signingPrivateKey: otherMat.ik.privateKey, // Wrong signing key!
    });
    const badCertRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/devices/register", {
        method: "POST",
        headers: { Authorization: `Bearer ${carolToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "dev_carol_bad",
          platform: "web",
          publicKeySpkiB64: carolMat.publicKeySpkiB64,
          identityKeySpkiB64: carolMat.identityKeySpkiB64,
          keySignatureB64: validRegSig,
          peerCertificate: forgedCert,
          keyVersion: 1,
          challenge: badCh.challenge,
        }),
      }),
      env,
      deps,
    );
    expect(badCertRes.status).toBe(400);

    // 3. Alice sends while Carol is awaiting_key; Carol registers; /pending-grants exposes peerCertificate & omits keySignatureB64
    const initRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "grp_cert_case",
          originDeviceId: "dev_alice_1",
          mediaCategory: "image",
          mimeType: "image/jpeg",
          plaintextSizeBytes: 500,
          encryptedSizeBytes: 1024,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryptedMetadata: makeEncryptedMetadata(),
          encryption: makeEncryptionEnvelope([{ handle: bobReg.targetHandle, keyVersion: 1 }]),
        }),
      }),
      env,
      deps,
    );
    const { mediaId } = (await initRes.json()) as { mediaId: string };
    await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_cert_case", mediaId }),
      }),
      env,
      deps,
    );

    const carolGood = await registerDeviceWithChallenge({ uid: "user_carol_3", token: carolToken, deviceId: "dev_carol_1", env, deps });
    const grantsRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/pending-grants", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_cert_case", mediaId }),
      }),
      env,
      deps,
    );
    expect(grantsRes.status).toBe(200);
    const grantsBody = (await grantsRes.json()) as { pendingGrants: Array<Record<string, unknown>> };
    expect(grantsBody.pendingGrants).toHaveLength(1);
    expect(grantsBody.pendingGrants[0].keySignatureB64).toBeUndefined();
    expect(grantsBody.pendingGrants[0].peerCertificate).toEqual(carolGood.peerCertificate);
    expect(await verifyPeerDeviceCertificate({
      certificate: grantsBody.pendingGrants[0].peerCertificate as PeerDeviceCertificate,
      identityKeySpkiB64: grantsBody.pendingGrants[0].identityKeySpkiB64 as string,
    })).toBe(true);
  });

  it("enforces Backblaze B2 endpoint validation and Cron subrequest budget persistence cleanly", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    // 1. parseB2Config strips trailing slashes and rejects insecure or embedded-credential endpoints
    const cleanCfg = parseB2Config(makeEnv({ B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com/" }));
    expect(cleanCfg.endpoint).toBe("https://s3.us-east-005.backblazeb2.com");
    expect(() => parseB2Config(makeEnv({ B2_ENDPOINT: "http://s3.us-east-005.backblazeb2.com" }))).toThrow("b2_endpoint_missing_or_insecure");
    expect(() => parseB2Config(makeEnv({ B2_ENDPOINT: "https://user:pass@s3.us-east-005.backblazeb2.com" }))).toThrow("b2_endpoint_missing_or_insecure");

    // 2. Cron respects MEDIA_CRON_MAX_ITEMS_PER_PHASE + MEDIA_CRON_SUBREQUEST_BUDGET and resumes cleanly via checkpoint
    for (let i = 0; i < 6; i += 1) {
      const mId = `med_subreq_${i}`;
      const expIso = new Date(nowMs - 60_000 + i * 1000).toISOString();
      fs.seed(`conversations/dm_subreq/mediaMessages/${mId}`, {
        mediaId: mId,
        conversationId: "dm_subreq",
        senderId: "user_a",
        pendingDeviceCount: 1,
        status: "available",
        expiresAt: expIso,
      });
      fs.seed(`media_expiry_queue/dm_subreq:${mId}`, {
        mediaId: mId,
        conversationId: "dm_subreq",
        b2ObjectKey: `tmp/dm_subreq/${mId}.bin`,
        expiresAt: expIso,
      });
    }

    const cappedEnv = makeEnv({
      MEDIA_CRON_MAX_ITEMS_PER_PHASE: "2",
      MEDIA_CRON_SUBREQUEST_BUDGET: "25",
    });
    const sweep1 = await handleScheduledMediaMaintenance(cappedEnv, { fetchImpl: fs.fetch, nowMs: () => nowMs, b2Override: b2 });
    expect(sweep1.phaseErrors).toEqual([]);
    expect(sweep1.expiredProcessed).toBeLessThanOrEqual(2);

    const sweep2 = await handleScheduledMediaMaintenance(
      makeEnv({ MEDIA_CRON_MAX_ITEMS_PER_PHASE: "10" }),
      { fetchImpl: fs.fetch, nowMs: () => nowMs + 10_000, b2Override: b2 },
    );
    expect(sweep2.phaseErrors).toEqual([]);
    for (let i = 0; i < 6; i += 1) {
      expect(fs.getData(`conversations/dm_subreq/mediaMessages/med_subreq_${i}`)?.status).toBe("expired");
    }

    // 3. Enforce subrequest budget across Phase 4 (active expiry queue sweep) and Phase 5 (account deletion sweep)
    const fs45 = new InMemoryFirestoreMock();
    for (let i = 0; i < 6; i += 1) {
      const mId = `med_p4_${i}`;
      const futureIso = new Date(nowMs + 5 * 86_400_000).toISOString();
      fs45.seed(`conversations/dm_p4/mediaMessages/${mId}`, {
        mediaId: mId,
        conversationId: "dm_p4",
        senderId: "user_a",
        pendingDeviceCount: 1,
        status: "available",
        expiresAt: futureIso,
      });
      fs45.seed(`conversations/dm_p4/mediaMessages/${mId}/deviceDeliveries/user_stale_${i}:dev_${i}`, {
        targetKey: `user_stale_${i}:dev_${i}`,
        uid: `user_stale_${i}`,
        deviceId: `dev_${i}`,
        status: "pending",
      });
      fs45.seed(`users/user_stale_${i}/devices/dev_${i}`, {
        deviceId: `dev_${i}`,
        status: "signed_out",
        lastActiveAt: new Date(nowMs - 60_000).toISOString(),
      });
      fs45.seed(`media_expiry_queue/dm_p4:${mId}`, {
        mediaId: mId,
        conversationId: "dm_p4",
        b2ObjectKey: `tmp/dm_p4/${mId}.bin`,
        expiresAt: futureIso,
      });
      fs45.seed(`account_deletion_jobs/user_del_${i}`, { status: "completed" });
      fs45.seed(`users/user_del_${i}/devices/dev_x_${i}`, { status: "active", targetHandle: `tgt_del_${i}` });
    }

    let countedRequests = 0;
    const countingFetch: typeof fetch = (input, init) => {
      countedRequests += 1;
      return fs45.fetch(input, init);
    };

    const budgetSweep1 = await handleScheduledMediaMaintenance(
      makeEnv({ MEDIA_CRON_MAX_ITEMS_PER_PHASE: "10", MEDIA_CRON_SUBREQUEST_BUDGET: "22" }),
      { fetchImpl: countingFetch, nowMs: () => nowMs, b2Override: b2 },
    );
    expect(budgetSweep1.phaseErrors).toEqual([]);
    // Must stop near budget (never scan all 6 Phase-4 + all 6 Phase-5 items, leaving headroom before Workers Free 50 limit)
    expect(countedRequests).toBeLessThanOrEqual(30);
    expect(budgetSweep1.staleOrDeletedPruned).toBeLessThan(6);
    expect(budgetSweep1.accountDeletionsProcessed).toBe(0);
  });

  it("parses and builds S3/B2 XML payloads without DOMParser for Cloudflare Workers compatibility", () => {
    const originalDomParser = (globalThis as { DOMParser?: unknown }).DOMParser;
    (globalThis as { DOMParser?: unknown }).DOMParser = undefined;
    try {
      const mpInit = parseXML(
        `<?xml version="1.0" encoding="UTF-8"?>
         <InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
           <Bucket>cadux-media-staging</Bucket>
           <Key>tmp/c1/m1.bin</Key>
           <UploadId>4_zUploadId123</UploadId>
         </InitiateMultipartUploadResult>`,
      );
      expect((mpInit.InitiateMultipartUploadResult as Record<string, unknown>).UploadId).toBe("4_zUploadId123");

      const versions = parseXML(
        `<ListVersionsResult>
           <IsTruncated>false</IsTruncated>
           <Version><Key>tmp/c1/m1.bin</Key><VersionId>ver1</VersionId></Version>
           <Version><Key>tmp/c1/m1.bin</Key><VersionId>ver2</VersionId></Version>
           <DeleteMarker><Key>tmp/c1/m1.bin</Key><VersionId>dm1</VersionId></DeleteMarker>
         </ListVersionsResult>`,
      );
      const resultObj = versions.ListVersionsResult as Record<string, unknown>;
      expect(Array.isArray(resultObj.Version)).toBe(true);
      expect((resultObj.Version as Array<Record<string, unknown>>)).toHaveLength(2);
      expect((resultObj.DeleteMarker as Record<string, unknown>).VersionId).toBe("dm1");

      const protoSafe = parseXML(`<Root><__proto__><polluted>yes</polluted></__proto__><Safe>ok &amp; valid</Safe></Root>`);
      expect((({} as Record<string, unknown>).polluted)).toBeUndefined();
      expect((protoSafe.Root as Record<string, unknown>).Safe).toBe("ok & valid");

      const body = XmlNode.of("CompleteMultipartUpload").c(
        XmlNode.of("Part").c(XmlNode.of("PartNumber", "1")).c(XmlNode.of("ETag").c(new XmlText("\"etag-1\""))),
      );
      expect(body.toString()).toBe("<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;etag-1&quot;</ETag></Part></CompleteMultipartUpload>");
    } finally {
      (globalThis as { DOMParser?: unknown }).DOMParser = originalDomParser;
    }
  });

  it("prunes malformed FCM v1 tokens returning INVALID_ARGUMENT while retaining valid tokens on non-token errors", async () => {
    const fs = new InMemoryFirestoreMock();
    fs.seed("users/user_bob/notificationTokens/bad_tok_1", { token: "bad-token", platform: "android" });
    fs.seed("users/user_bob/notificationTokens/good_tok_2", { token: "valid-token", platform: "android" });

    const fcmFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://fcm.googleapis.com/")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { message?: { token?: string } };
        if (payload.message?.token === "bad-token") {
          return new Response(JSON.stringify({
            error: {
              code: 400,
              message: "The registration token is not a valid FCM registration token",
              status: "INVALID_ARGUMENT",
              details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "message.token", description: "Invalid" }] }],
            },
          }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ error: { code: 403, message: "Forbidden", status: "PERMISSION_DENIED" } }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      return fs.fetch(input, init);
    };

    const res = await dispatchMediaAvailableFcm({
      projectId: PROJECT_ID,
      accessToken: "mock-access-token",
      recipientUids: ["user_bob"],
      currentMemberIds: ["user_alice", "user_bob"],
      conversationId: "dm_fcm_prune",
      mediaId: "med_fcm_prune_1",
      senderId: "user_alice",
      mediaCategory: "image",
      isGroup: false,
      conversationTitle: "Test",
      fetchImpl: fcmFetch,
    });

    expect(res.cleaned).toBe(1);
    expect(fs.getData("users/user_bob/notificationTokens/bad_tok_1")).toBeNull();
    expect(fs.getData("users/user_bob/notificationTokens/good_tok_2")).not.toBeNull();
  });

  it("supports non-E2EE MVP transport-v1 uploads, direct offline device claiming without recovery keys, and B2 cleanup", async () => {
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_mvp");
    fs.seedEligibleUser("user_bob_mvp");
    fs.seed("conversations/dm_mvp_1", {
      kind: "direct",
      title: "",
      memberIds: ["user_alice_mvp", "user_bob_mvp"],
      disappearingAfterSeconds: 0,
    });

    const env = makeEnv();
    const deps = { fetchImpl: fs.fetch, nowMs: () => nowMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    const aliceToken = await signUserIdToken("user_alice_mvp", nowSec);
    const bobToken = await signUserIdToken("user_bob_mvp", nowSec);

    await registerDeviceWithChallenge({ uid: "user_alice_mvp", token: aliceToken, deviceId: "web_alice_mvp", env, deps });

    // Unsafe SVG MIME still blocked even in transport-v1 mode
    const badMimeRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_mvp_1",
          originDeviceId: "web_alice_mvp",
          encryptionMode: "transport-tls-sse-b2",
          mediaCategory: "image",
          mimeType: "image/svg+xml",
          mediaMetadata: { fileName: "exploit.svg", mimeType: "image/svg+xml" },
          plaintextSizeBytes: 512,
          encryptedSizeBytes: 512,
          ciphertextSha256: "a".repeat(64),
          plaintextSha256: "a".repeat(64),
        }),
      }),
      env,
      deps,
    );
    expect(badMimeRes.status).toBe(400);

    // Valid transport-v1 PDF upload while Bob has no registered device yet (awaiting_key)
    const initRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "dm_mvp_1",
          originDeviceId: "web_alice_mvp",
          encryptionMode: "transport-tls-sse-b2",
          mediaCategory: "document",
          mimeType: "application/pdf",
          mediaMetadata: { fileName: "../docs/report.pdf", mimeType: "application/pdf", caption: "Quarterly report" },
          plaintextSizeBytes: 4096,
          encryptedSizeBytes: 4096,
          ciphertextSha256: "b".repeat(64),
          plaintextSha256: "b".repeat(64),
          encryption: {
            version: "cadux-media-transport-v1",
            payloadCipher: "NONE-HTTPS-SSE-B2",
            keyWrapAlg: "NONE",
            baseNonceB64: "",
          },
        }),
      }),
      env,
      deps,
    );
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as { mediaId: string; mode: string };
    expect(initBody.mode).toBe("single_put");

    const mediaDoc = fs.getData(`conversations/dm_mvp_1/mediaMessages/${initBody.mediaId}`);
    expect((mediaDoc?.encryptionHeader as Record<string, unknown>).version).toBe("cadux-media-transport-v1");
    expect((mediaDoc?.mediaMetadata as Record<string, unknown>).fileName).toBe(".._docs_report.pdf");
    expect(fs.getData(`conversations/dm_mvp_1/mediaMessages/${initBody.mediaId}/deviceDeliveries/user_bob_mvp:__awaiting_key__`)?.status).toBe("pending_key");

    (b2.headObject as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      exists: true,
      contentLength: 4096,
      eTag: "\"mvp-etag-1\"",
      versionId: "v-mvp-1",
      serverSideEncryption: "AES256",
    });
    const compRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
        method: "POST",
        headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mvp_1", mediaId: initBody.mediaId, eTag: "\"mvp-etag-1\"" }),
      }),
      env,
      deps,
    );
    expect(compRes.status).toBe(200);

    // Bob comes online, registers device, claims transport-v1 media directly without recovery keys, downloads & ACKs -> retained for 7 days until expiry!
    await registerDeviceWithChallenge({ uid: "user_bob_mvp", token: bobToken, deviceId: "and_bob_mvp", env, deps });
    const claimRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/claim-device", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mvp_1", mediaId: initBody.mediaId, deviceId: "and_bob_mvp" }),
      }),
      env,
      deps,
    );
    expect(claimRes.status).toBe(200);
    expect(fs.getData(`conversations/dm_mvp_1/mediaMessages/${initBody.mediaId}`)?.pendingDeviceCount).toBe(1);

    const dlRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mvp_1", mediaId: initBody.mediaId, deviceId: "and_bob_mvp" }),
      }),
      env,
      deps,
    );
    expect(dlRes.status).toBe(200);
    const dlBody = (await dlRes.json()) as { mediaMetadata: { fileName: string; caption?: string }; wrappedKey: unknown };
    expect(dlBody.mediaMetadata.fileName).toBe(".._docs_report.pdf");
    expect(dlBody.mediaMetadata.caption).toBe("Quarterly report");
    expect(dlBody.wrappedKey).toBeNull();

    const ackRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/ack", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mvp_1", mediaId: initBody.mediaId, deviceId: "and_bob_mvp" }),
      }),
      env,
      deps,
    );
    expect(ackRes.status).toBe(200);
    expect(((await ackRes.json()) as { purged: boolean }).purged).toBe(false);
    expect(fs.getData(`conversations/dm_mvp_1/mediaMessages/${initBody.mediaId}`)?.status).toBe("available");
    expect(b2.deleteCalls).toHaveLength(0);

    // Bob can still re-download before 7-day expiry, and Cron deletes only after 7 days
    const redlRes = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
        method: "POST",
        headers: { Authorization: `Bearer ${bobToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "dm_mvp_1", mediaId: initBody.mediaId, deviceId: "and_bob_mvp" }),
      }),
      env,
      deps,
    );
    expect(redlRes.status).toBe(200);

    const expiredClockMs = nowMs + 604_805_000;
    const expiryCron = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => expiredClockMs, b2Override: b2 });
    expect(expiryCron.expiredProcessed).toBe(1);
    expect(fs.getData(`conversations/dm_mvp_1/mediaMessages/${initBody.mediaId}`)?.status).toBe("expired");
    expect(b2.deleteCalls).toContain(`tmp/dm_mvp_1/${initBody.mediaId}.bin`);
  });

  it("enforces strict 7-day retention across image, video, audio, and document media without post-delivery deletion", async () => {
    let clockMs = Date.parse("2026-12-22T12:00:00.000Z");
    const fs = new InMemoryFirestoreMock();
    const b2 = makeMockB2();

    fs.seedEligibleUser("user_alice_ret");
    fs.seedEligibleUser("user_bob_ret");
    fs.seedEligibleUser("user_carol_ret");
    fs.seed("conversations/grp_ret_7d", {
      kind: "group",
      title: "Retention Group",
      memberIds: ["user_alice_ret", "user_bob_ret", "user_carol_ret"],
      disappearingAfterSeconds: 0,
    });
    fs.seed("user_settings/user_bob_ret", { notificationsEnabled: false });
    fs.seed("user_settings/user_carol_ret", { notificationsEnabled: false });

    const env = makeEnv({ ALLOW_LOCALHOST_ORIGINS: "false" });
    const deps = { fetchImpl: fs.fetch, nowMs: () => clockMs, jwksOverride: [rsaPublicJwk], b2Override: b2 };
    let token = async (uid: string) => signUserIdToken(uid, Math.floor(clockMs / 1000));

    await registerDeviceWithChallenge({ uid: "user_alice_ret", token: await token("user_alice_ret"), deviceId: "dev_alice_ret", env, deps });
    await registerDeviceWithChallenge({ uid: "user_bob_ret", token: await token("user_bob_ret"), deviceId: "dev_bob_ret", env, deps });

    const categories: Array<{ category: "image" | "video" | "audio" | "document"; mime: string; name: string }> = [
      { category: "image", mime: "image/jpeg", name: "photo.jpg" },
      { category: "video", mime: "video/mp4", name: "clip.mp4" },
      { category: "audio", mime: "audio/ogg", name: "voice.ogg" },
      { category: "document", mime: "application/pdf", name: "brief.pdf" },
    ];

    const mediaByCat = new Map<string, { mediaId: string; expiresAtIso: string }>();

    for (const item of categories) {
      const initRes = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/init", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_alice_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId: "grp_ret_7d",
            originDeviceId: "dev_alice_ret",
            encryptionMode: "transport-tls-sse-b2",
            mediaCategory: item.category,
            mimeType: item.mime,
            mediaMetadata: { fileName: item.name, mimeType: item.mime },
            plaintextSizeBytes: 2048,
            encryptedSizeBytes: 2048,
            ciphertextSha256: "e".repeat(64),
            plaintextSha256: "e".repeat(64),
            encryption: {
              version: "cadux-media-transport-v1",
              payloadCipher: "NONE-HTTPS-SSE-B2",
              keyWrapAlg: "NONE",
              baseNonceB64: "",
            },
          }),
        }),
        env,
        deps,
      );
      expect(initRes.status).toBe(200);
      const { mediaId } = (await initRes.json()) as { mediaId: string };

      (b2.headObject as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        exists: true,
        contentLength: 2048,
        eTag: `"ret-${item.category}"`,
        versionId: `v-ret-${item.category}`,
        serverSideEncryption: "AES256",
      });

      clockMs += 5_000;
      const compRes = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/upload/complete", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_alice_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId, eTag: `"ret-${item.category}"` }),
        }),
        env,
        deps,
      );
      expect(compRes.status).toBe(200);
      const compBody = (await compRes.json()) as { expiresAtIso: string };
      expect(compBody.expiresAtIso).toBe(new Date(clockMs + 604_800_000).toISOString());
      mediaByCat.set(item.category, { mediaId, expiresAtIso: compBody.expiresAtIso });
    }

    // Day 0 -> Day 2: Bob downloads & ACKs ALL 4 items. None may be deleted, and expiresAt must NOT change!
    for (const item of categories) {
      const { mediaId, expiresAtIso } = mediaByCat.get(item.category)!;
      const dl1 = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_bob_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId, deviceId: "dev_bob_ret" }),
        }),
        env,
        deps,
      );
      expect(dl1.status).toBe(200);
      expect(((await dl1.json()) as { expiresAtIso: string }).expiresAtIso).toBe(expiresAtIso);

      const ack1 = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/ack", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_bob_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId, deviceId: "dev_bob_ret" }),
        }),
        env,
        deps,
      );
      expect(ack1.status).toBe(200);
      expect(((await ack1.json()) as { purged: boolean }).purged).toBe(false);
      expect(fs.getData(`conversations/grp_ret_7d/mediaMessages/${mediaId}`)?.status).toBe("available");
      expect(fs.getData(`conversations/grp_ret_7d/mediaMessages/${mediaId}`)?.expiresAt).toBe(expiresAtIso);
    }
    expect(b2.deleteCalls).toHaveLength(0);

    // Day 4: Cron runs before 7-day expiry -> deletes NOTHING!
    clockMs += 4 * 86_400_000;
    const preExpiryCron = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => clockMs, b2Override: b2 });
    expect(preExpiryCron.expiredProcessed).toBe(0);
    expect(b2.deleteCalls).toHaveLength(0);

    // Bob re-downloads an already-acked item on Day 4; offline Carol enrolls on Day 4 and retrieves all 4!
    await registerDeviceWithChallenge({ uid: "user_carol_ret", token: await token("user_carol_ret"), deviceId: "dev_carol_late", env, deps });
    for (const item of categories) {
      const { mediaId, expiresAtIso } = mediaByCat.get(item.category)!;
      const bobRedl = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_bob_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId, deviceId: "dev_bob_ret" }),
        }),
        env,
        deps,
      );
      expect(bobRedl.status).toBe(200);

      const carolClaim = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/claim-device", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_carol_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId, deviceId: "dev_carol_late" }),
        }),
        env,
        deps,
      );
      expect(carolClaim.status).toBe(200);

      const carolDl = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_carol_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId, deviceId: "dev_carol_late" }),
        }),
        env,
        deps,
      );
      expect(carolDl.status).toBe(200);
      expect(fs.getData(`conversations/grp_ret_7d/mediaMessages/${mediaId}`)?.expiresAt).toBe(expiresAtIso);
    }

    // Manual "Delete for everyone" works independently on video before 7 days
    const videoId = mediaByCat.get("video")!.mediaId;
    const manualDel = await handleMediaWorkerRequest(
      new Request("https://cadux-media-worker.workers.dev/api/media/delete", {
        method: "POST",
        headers: { Authorization: `Bearer ${await token("user_alice_ret")}`, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId: videoId }),
      }),
      env,
      deps,
    );
    expect(manualDel.status).toBe(200);
    expect(((await manualDel.json()) as { purged: boolean }).purged).toBe(true);
    expect(b2.deleteCalls).toContain(`tmp/grp_ret_7d/${videoId}.bin`);

    // Day 8 (> 7 days): Cron expires ONLY remaining image/audio/document items
    clockMs += 4 * 86_400_000;
    const expiryCron = await handleScheduledMediaMaintenance(env, { fetchImpl: fs.fetch, nowMs: () => clockMs, b2Override: b2 });
    expect(expiryCron.phaseErrors).toEqual([]);
    expect(expiryCron.expiredProcessed).toBe(3);

    for (const item of categories) {
      const { mediaId } = mediaByCat.get(item.category)!;
      const expectedStatus = item.category === "video" ? "deleted_by_sender" : "expired";
      expect(fs.getData(`conversations/grp_ret_7d/mediaMessages/${mediaId}`)?.status).toBe(expectedStatus);

      const postExpDl = await handleMediaWorkerRequest(
        new Request("https://cadux-media-worker.workers.dev/api/media/download/url", {
          method: "POST",
          headers: { Authorization: `Bearer ${await token("user_bob_ret")}`, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: "grp_ret_7d", mediaId, deviceId: "dev_bob_ret" }),
        }),
        env,
        deps,
      );
      expect(postExpDl.status).toBe(410);
    }
  });
});
