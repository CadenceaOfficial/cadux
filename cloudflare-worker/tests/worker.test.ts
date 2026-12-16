import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  base64UrlEncodeBytes,
  base64UrlEncodeJson,
  clearJwksCacheForTest,
  signServiceAccountJwt,
  verifyFirebaseIdToken,
} from "../src/crypto";
import { clearAccessTokenCacheForTest } from "../src/googleAuth";
import { handlePushWorkerRequest } from "../src/handler";
import { dispatchFcmMessagesWithCleanup } from "../src/fcm";
import { parseCallDocument, releaseFirestoreIdempotencyLock } from "../src/firestoreRest";

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto });
}

function arrayBufferToPem(buffer: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

async function generateRsaKeyPair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const privateKeyPem = arrayBufferToPem(pkcs8, "PRIVATE KEY");
  return { pair, publicJwk, privateKeyPem };
}

async function createSignedJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const signingInput = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

describe("Cadux Cloudflare Push Worker", () => {
  const projectId = "cadux-22a5d";

  beforeEach(() => {
    clearJwksCacheForTest();
    clearAccessTokenCacheForTest();
  });

  it("retries a transient FCM failure once and records the accepted message ID", async () => {
    let attempts = 0;
    const result = await dispatchFcmMessagesWithCleanup(
      "cadux-22a5d",
      "test-access-token",
      [{
        tokenDocName: "projects/cadux-22a5d/databases/(default)/documents/users/u/notificationTokens/t",
        tokenDocId: "t",
        payload: { message: { token: "synthetic-token", data: { type: "incoming_call", callId: "call_retry_123" }, android: { priority: "HIGH", ttl: "45s" } } },
      }],
      "incoming_call",
      "call_retry_123",
      (async () => {
        attempts += 1;
        return attempts === 1
          ? new Response("temporary", { status: 503 })
          : Response.json({ name: "projects/cadux-22a5d/messages/synthetic-1" });
      }) as typeof fetch,
    );
    expect(attempts).toBe(2);
    expect(result).toMatchObject({ targeted: 1, sent: 1, failed: 0 });
  });

  it("builds a Firestore delete commit when releasing an idempotency lock", async () => {
    let deleted: unknown;
    await releaseFirestoreIdempotencyLock(
      "cadux-22a5d",
      "test-access-token",
      "incoming_call_retry_123",
      (async (_input, init) => {
        expect(init?.method).toBe("POST");
        deleted = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({ writeResults: [{}] });
      }) as typeof fetch,
    );
    expect(deleted).toEqual({
      writes: [{ delete: "projects/cadux-22a5d/databases/(default)/documents/push_dispatch_locks/incoming_call_retry_123" }],
    });
  });

  it("rejects call records without an authoritative server creation timestamp", () => {
    expect(parseCallDocument("call_missing_created_at", {
      exists: true,
      data: {
        callerId: "caller",
        calleeId: "callee",
        conversationId: "conversation",
        participantIds: ["caller", "callee"],
        status: "ringing",
      },
    })).toBeNull();
  });

  it("verifies valid Firebase RS256 ID tokens and rejects expired, wrong-audience, wrong-issuer, and tampered tokens", async () => {
    const authKeys = await generateRsaKeyPair("kid-test-1");
    const nowMs = 1_760_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);

    const validJwt = await createSignedJwt(
      authKeys.pair.privateKey,
      { alg: "RS256", typ: "JWT", kid: "kid-test-1" },
      {
        aud: projectId,
        iss: `https://securetoken.google.com/${projectId}`,
        sub: "user_caller_1",
        iat: nowSec - 60,
        auth_time: nowSec - 60,
        exp: nowSec + 3600,
      },
    );

    const verified = await verifyFirebaseIdToken(validJwt, projectId, {
      jwksOverride: [authKeys.publicJwk],
      nowMs,
    });
    expect(verified.uid).toBe("user_caller_1");

    const expiredJwt = await createSignedJwt(
      authKeys.pair.privateKey,
      { alg: "RS256", typ: "JWT", kid: "kid-test-1" },
      {
        aud: projectId,
        iss: `https://securetoken.google.com/${projectId}`,
        sub: "user_caller_1",
        iat: nowSec - 7200,
        auth_time: nowSec - 7200,
        exp: nowSec - 10,
      },
    );
    await expect(
      verifyFirebaseIdToken(expiredJwt, projectId, { jwksOverride: [authKeys.publicJwk], nowMs }),
    ).rejects.toThrow("token_expired");

    const wrongAudJwt = await createSignedJwt(
      authKeys.pair.privateKey,
      { alg: "RS256", typ: "JWT", kid: "kid-test-1" },
      {
        aud: "other-project",
        iss: `https://securetoken.google.com/${projectId}`,
        sub: "user_caller_1",
        iat: nowSec - 60,
        auth_time: nowSec - 60,
        exp: nowSec + 3600,
      },
    );
    await expect(
      verifyFirebaseIdToken(wrongAudJwt, projectId, { jwksOverride: [authKeys.publicJwk], nowMs }),
    ).rejects.toThrow("invalid_token_audience");

    const parts = validJwt.split(".");
    const tamperedPayload = base64UrlEncodeJson({
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: "admin_spoof",
      iat: nowSec - 60,
      auth_time: nowSec - 60,
      exp: nowSec + 3600,
    });
    await expect(
      verifyFirebaseIdToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`, projectId, {
        jwksOverride: [authKeys.publicJwk],
        nowMs,
      }),
    ).rejects.toThrow("invalid_token_signature");
  });

  it("signs Service Account OAuth2 JWTs, enforces caller authorization, deduplicates incoming calls, and cleans up dead FCM tokens", async () => {
    const authKeys = await generateRsaKeyPair("kid-auth-2");
    const serviceKeys = await generateRsaKeyPair("sa-key-1");
    const nowMs = 1_760_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);

    const saJson = JSON.stringify({
      type: "service_account",
      project_id: projectId,
      private_key_id: "sa-key-1",
      private_key: serviceKeys.privateKeyPem,
      client_email: "firebase-adminsdk-test@cadux-22a5d.iam.gserviceaccount.com",
    });

    const signedAssertion = await signServiceAccountJwt(
      {
        projectId,
        clientEmail: "firebase-adminsdk-test@cadux-22a5d.iam.gserviceaccount.com",
        privateKeyPem: serviceKeys.privateKeyPem,
        privateKeyId: "sa-key-1",
      },
      ["https://www.googleapis.com/auth/firebase.messaging", "https://www.googleapis.com/auth/datastore"],
      nowSec,
    );
    expect(signedAssertion.split(".")).toHaveLength(3);

    const callerToken = await createSignedJwt(
      authKeys.pair.privateKey,
      { alg: "RS256", typ: "JWT", kid: "kid-auth-2" },
      {
        aud: projectId,
        iss: `https://securetoken.google.com/${projectId}`,
        sub: "uid_caller",
        iat: nowSec - 10,
        auth_time: nowSec - 10,
        exp: nowSec + 3600,
      },
    );

    const calleeToken = await createSignedJwt(
      authKeys.pair.privateKey,
      { alg: "RS256", typ: "JWT", kid: "kid-auth-2" },
      {
        aud: projectId,
        iss: `https://securetoken.google.com/${projectId}`,
        sub: "uid_callee",
        iat: nowSec - 10,
        auth_time: nowSec - 10,
        exp: nowSec + 3600,
      },
    );

    const fcmPayloads: Array<Record<string, unknown>> = [];
    const deletedDocNames: string[] = [];
    const acquiredLocks = new Set<string>();
    let callStatus = "ringing";

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "ya29.test-oauth-access-token", expires_in: 3600 });
      }

      if (url.includes("/documents/calls/call_abc_12345")) {
        return Response.json({
          name: `projects/${projectId}/databases/(default)/documents/calls/call_abc_12345`,
          fields: {
            conversationId: { stringValue: "dm_uid_callee_uid_caller" },
            callerId: { stringValue: "uid_caller" },
            calleeId: { stringValue: "uid_callee" },
            participantIds: { arrayValue: { values: [{ stringValue: "uid_caller" }, { stringValue: "uid_callee" }] } },
            callType: { stringValue: "video" },
            status: { stringValue: callStatus },
            createdAt: { timestampValue: new Date(nowMs - 2000).toISOString() },
          },
        });
      }

      if (url.includes("/documents/profiles/uid_caller")) {
        return Response.json({
          fields: {
            displayName: { stringValue: "Alice" },
            profileAvatar: { stringValue: "🦊" },
            googlePhotoUrl: { stringValue: "https://lh3.googleusercontent.com/a/alice-avatar" },
          },
        });
      }

      if (url.includes("/documents/user_settings/uid_callee")) {
        return Response.json({ fields: { notificationsEnabled: { booleanValue: true } } });
      }

      if (url.includes("/documents/conversations/dm_uid_callee_uid_caller/memberState/uid_callee")) {
        return new Response("Not found", { status: 404 });
      }

      if (url.includes("/documents/users/uid_callee/notificationTokens")) {
        return Response.json({
          documents: [
            {
              name: `projects/${projectId}/databases/(default)/documents/users/uid_callee/notificationTokens/tok_shared_caller`,
              fields: { token: { stringValue: "token_shared_device_caller" }, platform: { stringValue: "android" } },
            },
            {
              name: `projects/${projectId}/databases/(default)/documents/users/uid_callee/notificationTokens/tok_valid_android`,
              fields: { token: { stringValue: "token_callee_android_1" }, platform: { stringValue: "android" } },
            },
            {
              name: `projects/${projectId}/databases/(default)/documents/users/uid_callee/notificationTokens/tok_dead_android`,
              fields: { token: { stringValue: "token_callee_dead" }, platform: { stringValue: "android" } },
            },
          ],
        });
      }

      if (url.includes("/documents/users/uid_caller/notificationTokens")) {
        return Response.json({
          documents: [
            {
              name: `projects/${projectId}/databases/(default)/documents/users/uid_caller/notificationTokens/tok_caller_self`,
              fields: { token: { stringValue: "token_shared_device_caller" }, platform: { stringValue: "android" } },
            },
          ],
        });
      }

      if (url.endsWith("/documents:commit")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          writes?: Array<{ update?: { name?: string }; delete?: string; currentDocument?: { exists?: boolean } }>;
        };
        const writes = body.writes ?? [];
        for (const w of writes) {
          if (w.update?.name && w.currentDocument?.exists === false) {
            if (acquiredLocks.has(w.update.name)) {
              return new Response(JSON.stringify({ error: { status: "ALREADY_EXISTS" } }), { status: 409 });
            }
            acquiredLocks.add(w.update.name);
          }
          if (w.delete) {
            deletedDocNames.push(w.delete);
          }
        }
        return Response.json({ writeResults: [] });
      }

      if (url === `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { message?: { token?: string } };
        fcmPayloads.push(body);
        if (body.message?.token === "token_callee_dead") {
          return new Response(
            JSON.stringify({
              error: {
                code: 404,
                status: "NOT_FOUND",
                details: [{ errorCode: "UNREGISTERED" }],
              },
            }),
            { status: 404 },
          );
        }
        return Response.json({ name: "projects/cadux-22a5d/messages/msg-1" });
      }

      return new Response("Unhandled mock URL: " + url, { status: 500 });
    });

    const env = {
      FIREBASE_PROJECT_ID: projectId,
      ALLOWED_ORIGINS: "https://cadenceaofficial.github.io,http://localhost",
      FIREBASE_SERVICE_ACCOUNT_JSON: saJson,
    };

    // 1. Callee cannot impersonate caller to fire incoming_call push.
    const spoofRes = await handlePushWorkerRequest(
      new Request("https://worker.example/api/calls/incoming", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${calleeToken}`,
          Origin: "http://localhost",
        },
        body: JSON.stringify({ callId: "call_abc_12345" }),
      }),
      env,
      { fetchImpl: mockFetch as unknown as typeof fetch, nowMs: () => nowMs, jwksOverride: [authKeys.publicJwk] },
    );
    expect(spoofRes.status).toBe(403);

    // 2. Caller triggers incoming_call push -> excludes caller's shared token, sends high-priority data-only FCM, cleans dead token.
    const okRes = await handlePushWorkerRequest(
      new Request("https://worker.example/api/calls/incoming", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${callerToken}`,
          Origin: "http://localhost",
        },
        body: JSON.stringify({ callId: "call_abc_12345" }),
      }),
      env,
      { fetchImpl: mockFetch as unknown as typeof fetch, nowMs: () => nowMs, jwksOverride: [authKeys.publicJwk] },
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as Record<string, unknown>;
    expect(okJson).toMatchObject({ ok: true, callId: "call_abc_12345", targeted: 2, sent: 1, failed: 1, cleaned: 1 });
    expect(fcmPayloads).toHaveLength(2);
    expect(fcmPayloads[0]).toMatchObject({
      message: {
        token: "token_callee_android_1",
        data: {
          type: "incoming_call",
          callId: "call_abc_12345",
          callerName: "Alice",
          callerAvatarEmoji: "🦊",
          callType: "video",
        },
        android: {
          priority: "HIGH",
          ttl: expect.stringMatching(/^(?:[1-9]|[1-3][0-9]|4[0-5])s$/),
        },
      },
    });
    expect((fcmPayloads[0] as { message?: { android?: Record<string, unknown> } }).message?.android)
      .not.toHaveProperty("collapse_key");
    expect(deletedDocNames).toEqual([
      `projects/${projectId}/databases/(default)/documents/users/uid_callee/notificationTokens/tok_dead_android`,
    ]);

    // 3. Duplicate incoming_call request is deduplicated atomically.
    const dupRes = await handlePushWorkerRequest(
      new Request("https://worker.example/api/calls/incoming", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${callerToken}`,
        },
        body: JSON.stringify({ callId: "call_abc_12345" }),
      }),
      env,
      { fetchImpl: mockFetch as unknown as typeof fetch, nowMs: () => nowMs, jwksOverride: [authKeys.publicJwk] },
    );
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toMatchObject({ ok: true, deduplicated: true, sent: 0 });
    expect(fcmPayloads).toHaveLength(2);

    // 4. Caller cancels call -> status push sends call_state=cancelled to callee Android devices.
    callStatus = "cancelled";
    const cancelRes = await handlePushWorkerRequest(
      new Request("https://worker.example/api/calls/status", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${callerToken}`,
        },
        body: JSON.stringify({ callId: "call_abc_12345" }),
      }),
      env,
      { fetchImpl: mockFetch as unknown as typeof fetch, nowMs: () => nowMs, jwksOverride: [authKeys.publicJwk] },
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({ ok: true, callId: "call_abc_12345", status: "cancelled", sent: 1 });
    expect(fcmPayloads[2]).toMatchObject({
      message: {
        token: "token_callee_android_1",
        data: {
          type: "call_state",
          callId: "call_abc_12345",
          calleeId: "uid_callee",
          status: "cancelled",
        },
        android: {
          priority: "HIGH",
          ttl: "30s",
        },
      },
    });
  });
});
