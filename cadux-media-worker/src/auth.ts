import type { Env, ServiceAccountCredentials, VerifiedFirebaseUser } from "./types";

const FIREBASE_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FIREBASE_SCOPES = [
  "https://www.googleapis.com/auth/datastore",
  "https://www.googleapis.com/auth/firebase.messaging",
  "https://www.googleapis.com/auth/identitytoolkit",
];
const IDENTITY_TOOLKIT_BASE = "https://identitytoolkit.googleapis.com/v1";
const SAFE_UID_PATTERN = /^[A-Za-z0-9_-]{3,128}$/;
const AUTH_LOOKUP_CACHE_TTL_MS = 30_000;
const DEFAULT_JWKS_TTL_MS = 300_000;
const EXPIRY_SAFETY_MARGIN_MS = 300_000;
const MAX_CLOCK_SKEW_SEC = 300;

interface CachedJwks {
  keysByKid: Record<string, JsonWebKey>;
  expiresAtMs: number;
}

interface CachedAccessToken {
  clientEmail: string;
  projectId: string;
  token: string;
  expiresAtMs: number;
}

interface CachedAccountState {
  disabled: boolean;
  validSinceSec: number;
  expiresAtMs: number;
}

let cachedJwks: CachedJwks | null = null;
let cachedAccessToken: CachedAccessToken | null = null;
const cachedAccountStates = new Map<string, CachedAccountState>();

export function clearAuthCachesForTest(): void {
  cachedJwks = null;
  cachedAccessToken = null;
  cachedAccountStates.clear();
}

function base64UrlDecodeToBytes(input: string): Uint8Array {
  const clean = input.replace(/-/g, "+").replace(/_/g, "/");
  const paddingNeeded = (4 - (clean.length % 4)) % 4;
  const padded = clean + "=".repeat(paddingNeeded);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(value)));
}

function pkcs8PemToDerBytes(rawPem: string): Uint8Array {
  const body = rawPem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!body) {
    throw new Error("invalid_private_key");
  }
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function parseServiceAccountConfig(
  env: Pick<Env, "FIREBASE_PROJECT_ID" | "FIREBASE_SERVICE_ACCOUNT_JSON">,
): ServiceAccountCredentials {
  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
  if (!projectId) throw new Error("missing_project_id");
  const rawJson = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ?? "";
  if (!rawJson) throw new Error("service_account_missing");

  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("service_account_invalid");
  }
  if (parsed.type !== undefined && parsed.type !== "service_account") {
    throw new Error("service_account_invalid_type");
  }
  const jsonProjectId = typeof parsed.project_id === "string" ? parsed.project_id.trim() : "";
  if (jsonProjectId && jsonProjectId !== projectId) {
    throw new Error("service_account_project_mismatch");
  }
  const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
  const privateKey = typeof parsed.private_key === "string" ? parsed.private_key : "";
  const privateKeyId = typeof parsed.private_key_id === "string" ? parsed.private_key_id.trim() : undefined;

  if (!clientEmail || !clientEmail.includes("@") || !privateKey.includes("PRIVATE KEY")) {
    throw new Error("service_account_incomplete");
  }

  return {
    projectId,
    clientEmail,
    privateKeyPem: privateKey.replace(/\\n/g, "\n").trim(),
    privateKeyId,
  };
}

export async function getGoogleAccessToken(
  creds: ServiceAccountCredentials,
  options?: { fetchImpl?: typeof fetch; nowMs?: number },
): Promise<string> {
  const nowMs = options?.nowMs ?? Date.now();
  if (
    cachedAccessToken
    && cachedAccessToken.clientEmail === creds.clientEmail
    && cachedAccessToken.projectId === creds.projectId
    && cachedAccessToken.expiresAtMs - EXPIRY_SAFETY_MARGIN_MS > nowMs
  ) {
    return cachedAccessToken.token;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const header: Record<string, string> = { alg: "RS256", typ: "JWT" };
  if (creds.privateKeyId) header.kid = creds.privateKeyId;

  const payload = {
    iss: creds.clientEmail,
    sub: creds.clientEmail,
    aud: GOOGLE_TOKEN_URL,
    scope: FIREBASE_SCOPES.join(" "),
    iat: nowSec,
    exp: nowSec + 3600,
  };

  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const der = pkcs8PemToDerBytes(creds.privateKeyPem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength) as ArrayBuffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  const assertion = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;

  const fetchImpl = options?.fetchImpl ?? fetch;
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  if (!response.ok) {
    throw new Error(`oauth_token_exchange_http_${response.status}`);
  }
  const tokenBody = (await response.json()) as { access_token?: string; expires_in?: number };
  const accessToken = typeof tokenBody.access_token === "string" ? tokenBody.access_token.trim() : "";
  if (!accessToken) throw new Error("oauth_token_missing");

  const expiresInSec = typeof tokenBody.expires_in === "number" && Number.isFinite(tokenBody.expires_in)
    ? tokenBody.expires_in
    : 3600;
  cachedAccessToken = {
    clientEmail: creds.clientEmail,
    projectId: creds.projectId,
    token: accessToken,
    expiresAtMs: nowMs + Math.max(60, expiresInSec) * 1000,
  };
  return accessToken;
}

function parseMaxAgeMs(cacheControl: string | null): number {
  const match = cacheControl?.match(/max-age=(\d+)/i);
  if (!match) return DEFAULT_JWKS_TTL_MS;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_JWKS_TTL_MS;
  return Math.min(seconds * 1000, 21_600_000);
}

async function resolveSigningJwk(
  kid: string,
  nowMs: number,
  fetchImpl: typeof fetch,
  jwksOverride?: JsonWebKey[],
): Promise<JsonWebKey | null> {
  if (jwksOverride) {
    return jwksOverride.find((k) => (k as JsonWebKey & { kid?: string }).kid === kid) ?? null;
  }
  if (cachedJwks && cachedJwks.expiresAtMs > nowMs && cachedJwks.keysByKid[kid]) {
    return cachedJwks.keysByKid[kid];
  }
  const response = await fetchImpl(FIREBASE_JWKS_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    if (cachedJwks?.keysByKid[kid]) return cachedJwks.keysByKid[kid];
    throw new Error("jwks_fetch_failed");
  }
  const body = (await response.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  if (!Array.isArray(body.keys)) throw new Error("jwks_invalid_response");
  const nextKeys: Record<string, JsonWebKey> = {};
  for (const key of body.keys) {
    if (key && typeof key.kid === "string" && key.kid) {
      nextKeys[key.kid] = key;
    }
  }
  cachedJwks = { keysByKid: nextKeys, expiresAtMs: nowMs + parseMaxAgeMs(response.headers.get("Cache-Control")) };
  return nextKeys[kid] ?? null;
}

function decodeJwtJsonPart(part: string): Record<string, unknown> {
  const parsed = JSON.parse(new TextDecoder().decode(base64UrlDecodeToBytes(part))) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_jwt_json");
  }
  return parsed as Record<string, unknown>;
}

export async function verifyFirebaseIdToken(
  rawToken: string,
  projectId: string,
  options?: {
    fetchImpl?: typeof fetch;
    jwksOverride?: JsonWebKey[];
    nowMs?: number;
  },
): Promise<VerifiedFirebaseUser> {
  const parts = rawToken.trim().split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("invalid_token_format");
  }
  const header = decodeJwtJsonPart(parts[0]);
  const payload = decodeJwtJsonPart(parts[1]);
  const signatureBytes = base64UrlDecodeToBytes(parts[2]);

  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid.trim()) {
    throw new Error("invalid_token_header");
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (payload.aud !== projectId) throw new Error("invalid_token_audience");
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error("invalid_token_issuer");

  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!SAFE_UID_PATTERN.test(sub)) throw new Error("invalid_token_subject");

  const exp = typeof payload.exp === "number" ? payload.exp : Number.NaN;
  const iat = typeof payload.iat === "number" ? payload.iat : Number.NaN;
  const authTime = typeof payload.auth_time === "number" ? payload.auth_time : iat;

  if (!Number.isFinite(exp) || exp <= nowSec) throw new Error("token_expired");
  if (!Number.isFinite(iat) || iat > nowSec + MAX_CLOCK_SKEW_SEC) throw new Error("invalid_token_iat");
  if (!Number.isFinite(authTime) || authTime > nowSec + MAX_CLOCK_SKEW_SEC) throw new Error("invalid_token_auth_time");

  const jwk = await resolveSigningJwk(header.kid.trim(), nowMs, options?.fetchImpl ?? fetch, options?.jwksOverride);
  if (!jwk) throw new Error("signing_key_not_found");

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const sigBuf = signatureBytes.buffer.slice(
    signatureBytes.byteOffset,
    signatureBytes.byteOffset + signatureBytes.byteLength,
  ) as ArrayBuffer;
  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    sigBuf,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!verified) throw new Error("invalid_token_signature");

  return {
    uid: sub,
    authTimeSec: Math.floor(authTime),
    issuedAtSec: Math.floor(iat),
    expiresAtSec: Math.floor(exp),
  };
}

export function decodeBase64Strict(b64: string, maxDecodedBytes = 1024): Uint8Array {
  const clean = b64.trim();
  if (!clean || clean.length > Math.ceil((maxDecodedBytes * 4) / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new Error("invalid_base64");
  }
  const binary = atob(clean);
  if (binary.length === 0 || binary.length > maxDecodedBytes) {
    throw new Error("invalid_base64_length");
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function parseDerInteger(sigBytes: Uint8Array, offset: number, seqEnd: number): { magnitude: Uint8Array; nextOffset: number } {
  if (offset + 2 > seqEnd || sigBytes[offset] !== 0x02) {
    throw new Error("invalid_ecdsa_der_int");
  }
  const intLen = sigBytes[offset + 1];
  if (intLen < 1 || intLen > 33) {
    throw new Error("invalid_ecdsa_der_int_length");
  }
  const start = offset + 2;
  const end = start + intLen;
  if (end > seqEnd) {
    throw new Error("invalid_ecdsa_der_bounds");
  }
  const slice = sigBytes.subarray(start, end);
  // ASN.1 DER forbids negative integers (MSB set without leading 0x00)
  // and forbids redundant leading 0x00 padding when the next byte has MSB 0.
  if ((slice[0] & 0x80) !== 0) {
    throw new Error("invalid_ecdsa_negative_int");
  }
  if (slice.length > 1 && slice[0] === 0x00 && (slice[1] & 0x80) === 0) {
    throw new Error("invalid_ecdsa_noncanonical_int");
  }
  const trimmed = slice[0] === 0x00 ? slice.subarray(1) : slice;
  if (trimmed.length === 0 || trimmed.length > 32 || isAllZero(trimmed)) {
    throw new Error("invalid_ecdsa_scalar_range");
  }
  return { magnitude: trimmed, nextOffset: end };
}

function derEcdsaToP1363(sigBytes: Uint8Array): Uint8Array {
  // WebCrypto outputs raw 64-byte IEEE P-1363 (r || s); native mobile SDKs emit strict ASN.1 DER.
  if (sigBytes.length === 64) {
    const r = sigBytes.subarray(0, 32);
    const s = sigBytes.subarray(32, 64);
    if (isAllZero(r) || isAllZero(s)) {
      throw new Error("invalid_ecdsa_zero_scalar");
    }
    return sigBytes;
  }
  if (sigBytes.length < 8 || sigBytes.length > 72 || sigBytes[0] !== 0x30) {
    throw new Error("invalid_ecdsa_signature_format");
  }

  let offset = 2;
  let seqContentLen = sigBytes[1];
  if (seqContentLen === 0x81) {
    if (sigBytes.length < 3 || sigBytes[2] < 0x80) {
      throw new Error("invalid_ecdsa_noncanonical_seq_len");
    }
    seqContentLen = sigBytes[2];
    offset = 3;
  } else if ((seqContentLen & 0x80) !== 0) {
    throw new Error("invalid_ecdsa_unsupported_seq_len");
  }

  const seqEnd = offset + seqContentLen;
  if (seqEnd !== sigBytes.length) {
    throw new Error("invalid_ecdsa_trailing_bytes");
  }

  const r = parseDerInteger(sigBytes, offset, seqEnd);
  const s = parseDerInteger(sigBytes, r.nextOffset, seqEnd);
  if (s.nextOffset !== seqEnd) {
    throw new Error("invalid_ecdsa_extra_elements");
  }

  const out = new Uint8Array(64);
  out.set(r.magnitude, 32 - r.magnitude.length);
  out.set(s.magnitude, 32 + (32 - s.magnitude.length));
  return out;
}

export async function verifyFirebaseAccountActive(params: {
  projectId: string;
  accessToken: string;
  uid: string;
  authTimeSec: number;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<{ ok: boolean; reason?: "disabled" | "revoked" | "not_found" | "lookup_failed" }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const nowMs = params.nowMs ?? Date.now();
  const cacheKey = `${params.projectId}:${params.uid}`;
  const cached = cachedAccountStates.get(cacheKey);

  if (cached && cached.expiresAtMs > nowMs) {
    if (cached.disabled) return { ok: false, reason: "disabled" };
    if (cached.validSinceSec > params.authTimeSec) return { ok: false, reason: "revoked" };
    return { ok: true };
  }

  const response = await fetchImpl(
    `${IDENTITY_TOOLKIT_BASE}/projects/${encodeURIComponent(params.projectId)}/accounts:lookup`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ localId: [params.uid] }),
    },
  ).catch(() => null);

  if (!response || !response.ok) {
    return { ok: false, reason: "lookup_failed" };
  }

  const body = (await response.json().catch(() => null)) as {
    users?: Array<{ localId?: string; disabled?: boolean; validSince?: string }>;
  } | null;
  const user = body?.users?.find((u) => u.localId === params.uid);
  if (!user) {
    return { ok: false, reason: "not_found" };
  }

  const disabled = user.disabled === true;
  const parsedValidSince = user.validSince !== undefined ? Number(user.validSince) : 0;
  const validSinceSec = Number.isFinite(parsedValidSince) ? parsedValidSince : 0;

  if (cachedAccountStates.size >= 1024) {
    cachedAccountStates.clear();
  }
  cachedAccountStates.set(cacheKey, {
    disabled,
    validSinceSec,
    expiresAtMs: nowMs + AUTH_LOOKUP_CACHE_TTL_MS,
  });

  if (disabled) return { ok: false, reason: "disabled" };
  if (validSinceSec > params.authTimeSec) return { ok: false, reason: "revoked" };
  return { ok: true };
}

export async function validateEcdhP256Spki(publicKeySpkiB64: string): Promise<void> {
  const spki = decodeBase64Strict(publicKeySpkiB64, 256);
  const buf = spki.buffer.slice(spki.byteOffset, spki.byteOffset + spki.byteLength) as ArrayBuffer;
  await crypto.subtle.importKey(
    "spki",
    buf,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
}

export function buildDeviceCertificatePayload(params: {
  uid: string;
  targetHandle: string;
  identityKeyFingerprint: string;
  publicKeySpkiB64: string;
  keyVersion: number;
}): string {
  return `cadux-device-cert-v1:${params.uid}:${params.targetHandle}:${params.identityKeyFingerprint}:${params.publicKeySpkiB64}:${params.keyVersion}`;
}

export async function computeSpkiSha256Hex(spkiB64: string): Promise<string> {
  const bytes = decodeBase64Strict(spkiB64, 256);
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyDeviceKeySignature(params: {
  identityKeySpkiB64: string;
  keySignatureB64: string;
  canonicalPayload: string;
}): Promise<boolean> {
  try {
    const ikBytes = decodeBase64Strict(params.identityKeySpkiB64, 256);
    const sigBytes = derEcdsaToP1363(decodeBase64Strict(params.keySignatureB64, 128));
    const ikBuf = ikBytes.buffer.slice(ikBytes.byteOffset, ikBytes.byteOffset + ikBytes.byteLength) as ArrayBuffer;
    const sigBuf = sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer;
    const ik = await crypto.subtle.importKey(
      "spki",
      ikBuf,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      ik,
      sigBuf,
      new TextEncoder().encode(params.canonicalPayload),
    );
  } catch {
    return false;
  }
}

export async function verifyPeerDeviceCertificate(params: {
  certificate: {
    version: string;
    uid: string;
    targetHandle: string;
    identityKeyFingerprint: string;
    publicKeySpkiB64: string;
    keyVersion: number;
    signatureB64: string;
  };
  identityKeySpkiB64: string;
}): Promise<boolean> {
  const { certificate, identityKeySpkiB64 } = params;
  if (certificate.version !== "cadux-device-cert-v1") return false;
  if (!Number.isInteger(certificate.keyVersion) || certificate.keyVersion < 1) return false;
  try {
    await validateEcdhP256Spki(certificate.publicKeySpkiB64);
    const actualFp = await computeSpkiSha256Hex(identityKeySpkiB64);
    if (actualFp !== certificate.identityKeyFingerprint) return false;
  } catch {
    return false;
  }
  return verifyDeviceKeySignature({
    identityKeySpkiB64,
    keySignatureB64: certificate.signatureB64,
    canonicalPayload: buildDeviceCertificatePayload({
      uid: certificate.uid,
      targetHandle: certificate.targetHandle,
      identityKeyFingerprint: certificate.identityKeyFingerprint,
      publicKeySpkiB64: certificate.publicKeySpkiB64,
      keyVersion: certificate.keyVersion,
    }),
  });
}
