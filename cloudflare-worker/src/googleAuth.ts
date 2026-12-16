import { signServiceAccountJwt } from "./crypto";
import type { ServiceAccountCredentials } from "./types";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FIREBASE_SCOPES = [
  "https://www.googleapis.com/auth/firebase.messaging",
  "https://www.googleapis.com/auth/datastore",
];
const EXPIRY_SAFETY_MARGIN_MS = 300_000;

interface CachedAccessToken {
  clientEmail: string;
  projectId: string;
  token: string;
  expiresAtMs: number;
}

// Only plain string + expiry metadata are cached across requests in the isolate.
let cachedAccessToken: CachedAccessToken | null = null;

export function clearAccessTokenCacheForTest(): void {
  cachedAccessToken = null;
}

export async function getGoogleAccessToken(
  creds: ServiceAccountCredentials,
  options?: {
    fetchImpl?: typeof fetch;
    nowMs?: number;
  },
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

  const assertion = await signServiceAccountJwt(creds, FIREBASE_SCOPES, Math.floor(nowMs / 1000));
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const fetchImpl = options?.fetchImpl ?? fetch;
  const response = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });

  if (!response.ok) {
    throw new Error(`oauth_token_exchange_http_${response.status}`);
  }

  const payload = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
  const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  const expiresInSec = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in)
    ? payload.expires_in
    : 3600;
  if (!accessToken) {
    throw new Error("oauth_token_missing");
  }

  cachedAccessToken = {
    clientEmail: creds.clientEmail,
    projectId: creds.projectId,
    token: accessToken,
    expiresAtMs: nowMs + Math.max(60, expiresInSec) * 1000,
  };
  return accessToken;
}
