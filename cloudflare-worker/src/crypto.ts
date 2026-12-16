import type { ServiceAccountCredentials, VerifiedFirebaseUser, WorkerRuntimeEnv } from "./types";

const FIREBASE_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const DEFAULT_JWKS_TTL_MS = 300_000;
const MAX_CLOCK_SKEW_SEC = 300;

interface CachedJwks {
  keysByKid: Record<string, JsonWebKey>;
  expiresAtMs: number;
}

// Stores only plain JWK JSON + expiry timestamp (no cross-request CryptoKey or I/O handles).
let cachedJwks: CachedJwks | null = null;

export function clearJwksCacheForTest(): void {
  cachedJwks = null;
}

export function base64UrlDecodeToBytes(input: string): Uint8Array {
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

export function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlEncodeJson(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return base64UrlEncodeBytes(bytes);
}

export function normalizePrivateKeyPem(rawPem: string): string {
  return rawPem.replace(/\\n/g, "\n").trim();
}

export function pkcs8PemToDerBytes(rawPem: string): Uint8Array {
  const normalized = normalizePrivateKeyPem(rawPem);
  const body = normalized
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

export async function importServiceAccountPrivateKey(rawPem: string): Promise<CryptoKey> {
  const der = pkcs8PemToDerBytes(rawPem);
  const buffer = der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength) as ArrayBuffer;
  return crypto.subtle.importKey(
    "pkcs8",
    buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export function parseServiceAccountConfig(env: Pick<WorkerRuntimeEnv, "FIREBASE_PROJECT_ID" | "FIREBASE_SERVICE_ACCOUNT_JSON">): ServiceAccountCredentials {
  const projectId = env.FIREBASE_PROJECT_ID?.trim() ?? "";
  if (!projectId) {
    throw new Error("missing_project_id");
  }
  const rawJson = env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ?? "";
  if (!rawJson) {
    throw new Error("service_account_missing");
  }

  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawJson) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("service_account_invalid");
    }
    parsed = value as Record<string, unknown>;
  } catch {
    throw new Error("service_account_invalid_json");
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
    privateKeyPem: normalizePrivateKeyPem(privateKey),
    privateKeyId,
  };
}

export async function signServiceAccountJwt(
  creds: ServiceAccountCredentials,
  scopes: string[],
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const header: Record<string, string> = {
    alg: "RS256",
    typ: "JWT",
  };
  if (creds.privateKeyId) {
    header.kid = creds.privateKeyId;
  }
  const payload = {
    iss: creds.clientEmail,
    sub: creds.clientEmail,
    aud: "https://oauth2.googleapis.com/token",
    scope: scopes.join(" "),
    iat: nowSec,
    exp: nowSec + 3600,
  };
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const key = await importServiceAccountPrivateKey(creds.privateKeyPem);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;
}

function parseMaxAgeMs(cacheControl: string | null): number {
  if (!cacheControl) return DEFAULT_JWKS_TTL_MS;
  const match = cacheControl.match(/max-age=(\d+)/i);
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
    return jwksOverride.find((key) => (key as JsonWebKey & { kid?: string }).kid === kid) ?? null;
  }

  if (cachedJwks && cachedJwks.expiresAtMs > nowMs && cachedJwks.keysByKid[kid]) {
    return cachedJwks.keysByKid[kid];
  }

  const response = await fetchImpl(FIREBASE_JWKS_URL, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    if (cachedJwks?.keysByKid[kid]) {
      return cachedJwks.keysByKid[kid];
    }
    throw new Error("jwks_fetch_failed");
  }

  const body = (await response.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  if (!body || !Array.isArray(body.keys)) {
    throw new Error("jwks_invalid_response");
  }
  const nextKeys: Record<string, JsonWebKey> = {};
  for (const key of body.keys) {
    if (key && typeof key.kid === "string" && key.kid) {
      nextKeys[key.kid] = key;
    }
  }
  const ttlMs = parseMaxAgeMs(response.headers.get("Cache-Control"));
  cachedJwks = {
    keysByKid: nextKeys,
    expiresAtMs: nowMs + ttlMs,
  };
  return nextKeys[kid] ?? null;
}

function decodeJwtJsonPart(part: string): Record<string, unknown> {
  const bytes = base64UrlDecodeToBytes(part);
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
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
  const token = rawToken.trim();
  const parts = token.split(".");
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

  if (payload.aud !== projectId) {
    throw new Error("invalid_token_audience");
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error("invalid_token_issuer");
  }
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub || sub.length > 128 || sub.includes("/")) {
    throw new Error("invalid_token_subject");
  }

  const exp = typeof payload.exp === "number" ? payload.exp : Number.NaN;
  const iat = typeof payload.iat === "number" ? payload.iat : Number.NaN;
  const authTime = typeof payload.auth_time === "number" ? payload.auth_time : iat;

  if (!Number.isFinite(exp) || exp <= nowSec) {
    throw new Error("token_expired");
  }
  if (!Number.isFinite(iat) || iat > nowSec + MAX_CLOCK_SKEW_SEC) {
    throw new Error("invalid_token_iat");
  }
  if (!Number.isFinite(authTime) || authTime > nowSec + MAX_CLOCK_SKEW_SEC) {
    throw new Error("invalid_token_auth_time");
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const jwk = await resolveSigningJwk(header.kid.trim(), nowMs, fetchImpl, options?.jwksOverride);
  if (!jwk) {
    throw new Error("signing_key_not_found");
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sigBuf = signatureBytes.buffer.slice(
    signatureBytes.byteOffset,
    signatureBytes.byteOffset + signatureBytes.byteLength,
  ) as ArrayBuffer;
  const verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBuf, signingInput);
  if (!verified) {
    throw new Error("invalid_token_signature");
  }

  return {
    uid: sub,
    authTimeSec: Math.floor(authTime),
    issuedAtSec: Math.floor(iat),
    expiresAtSec: Math.floor(exp),
  };
}
