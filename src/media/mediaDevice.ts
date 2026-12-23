import type { User } from "firebase/auth";
import { isAndroidNative } from "../native/android";
import { resolveMediaWorkerBaseUrl } from "./mediaConfig";

interface StoredDeviceKeys {
  uid: string;
  deviceId: string;
  keyVersion: number;
  targetHandle?: string;
  publicKeySpkiB64: string;
  identityKeySpkiB64: string;
  identityPrivateKey: CryptoKey;
  identityPublicKey: CryptoKey;
  ecdhPrivateKey: CryptoKey;
  ecdhPublicKey: CryptoKey;
  registeredWorkerUrl?: string;
  registeredAtMs?: number;
}

const DB_NAME = "cadux-media-device-db";
const DB_VERSION = 1;
const STORE_NAME = "deviceKeys";

const inMemoryRegistrations = new Map<string, Promise<{ deviceId: string; targetHandle?: string }>>();

function deviceIdStorageKey(uid: string): string {
  return `cadux-media-device-id-${uid}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function signCanonicalEcdsa(privateKey: CryptoKey, canonical: string): Promise<string> {
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(canonical),
  );
  return bytesToBase64(new Uint8Array(sig));
}

async function computeSpkiSha256Hex(spkiB64: string): Promise<string> {
  const raw = Uint8Array.from(atob(spkiB64), (c) => c.charCodeAt(0));
  const digest = await crypto.subtle.digest("SHA-256", raw);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function openDeviceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "uid" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Could not open device key store."));
  });
}

async function loadStoredKeys(uid: string): Promise<StoredDeviceKeys | null> {
  try {
    const db = await openDeviceDb();
    return await new Promise<StoredDeviceKeys | null>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(uid);
      req.onsuccess = () => resolve((req.result as StoredDeviceKeys | undefined) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function saveStoredKeys(record: StoredDeviceKeys): Promise<void> {
  try {
    const db = await openDeviceDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Could not save device keys."));
    });
  } catch {
    // Allow ephemeral fallback when IndexedDB is unavailable.
  }
}

export function getOrCreateDeviceId(uid: string): string {
  const prefix = isAndroidNative() ? "and_" : "web_";
  try {
    const existing = localStorage.getItem(deviceIdStorageKey(uid))?.trim();
    if (existing && /^[A-Za-z0-9_-]{8,128}$/.test(existing)) {
      return existing;
    }
  } catch {
    // Ignore storage read failure.
  }
  const bytes = new Uint8Array(12);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const next = `${prefix}${hex}`;
  try {
    localStorage.setItem(deviceIdStorageKey(uid), next);
  } catch {
    // Ignore storage write failure.
  }
  return next;
}

export async function ensureMediaDeviceRegistered(user: User): Promise<{
  deviceId: string;
  targetHandle?: string;
}> {
  const baseUrl = resolveMediaWorkerBaseUrl();
  if (!baseUrl) {
    throw new Error("Media Worker URL is not configured (VITE_MEDIA_WORKER_URL).");
  }
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("Browser Web Crypto support is unavailable for device authentication.");
  }

  const cacheKey = `${user.uid}:${baseUrl}`;
  const existingFlight = inMemoryRegistrations.get(cacheKey);
  if (existingFlight) return existingFlight;

  const task = (async () => {
    const idToken = await user.getIdToken();
    const platform: "android" | "web" = isAndroidNative() ? "android" : "web";
    let stored = await loadStoredKeys(user.uid);
    const deviceId = stored?.deviceId ?? getOrCreateDeviceId(user.uid);

    // If previously registered against this same Worker recently, confirm heartbeat first.
    if (stored && stored.registeredWorkerUrl === baseUrl && stored.registeredAtMs) {
      const hbRes = await fetch(`${baseUrl}/api/devices/heartbeat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ deviceId: stored.deviceId }),
      }).catch(() => null);
      if (hbRes?.ok) {
        return { deviceId: stored.deviceId, targetHandle: stored.targetHandle };
      }
    }

    if (!stored || stored.deviceId !== deviceId) {
      const [ik, ek] = await Promise.all([
        crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]),
        crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]),
      ]);
      const [ikSpki, ekSpki] = await Promise.all([
        crypto.subtle.exportKey("spki", ik.publicKey),
        crypto.subtle.exportKey("spki", ek.publicKey),
      ]);
      stored = {
        uid: user.uid,
        deviceId,
        keyVersion: 1,
        identityKeySpkiB64: bytesToBase64(new Uint8Array(ikSpki)),
        publicKeySpkiB64: bytesToBase64(new Uint8Array(ekSpki)),
        identityPrivateKey: ik.privateKey,
        identityPublicKey: ik.publicKey,
        ecdhPrivateKey: ek.privateKey,
        ecdhPublicKey: ek.publicKey,
      };
      await saveStoredKeys(stored);
    }

    // Request challenge + allocated targetHandle
    const chRes = await fetch(`${baseUrl}/api/devices/challenge`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "device_register", deviceId: stored.deviceId }),
    });
    if (!chRes.ok) {
      const errBody = (await chRes.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Device registration challenge failed (${chRes.status}).`);
    }
    const chJson = (await chRes.json()) as { challenge: string; targetHandle: string };

    let keyVersion = stored.keyVersion || 1;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const fp = await computeSpkiSha256Hex(stored.identityKeySpkiB64);
      const regCanonical = `cadux-device-key-v2:${user.uid}:${stored.deviceId}:${keyVersion}:${stored.publicKeySpkiB64}:${stored.identityKeySpkiB64}:${chJson.challenge}`;
      const certCanonical = `cadux-device-cert-v1:${user.uid}:${chJson.targetHandle}:${fp}:${stored.publicKeySpkiB64}:${keyVersion}`;
      const [keySignatureB64, certSigB64] = await Promise.all([
        signCanonicalEcdsa(stored.identityPrivateKey, regCanonical),
        signCanonicalEcdsa(stored.identityPrivateKey, certCanonical),
      ]);

      const regRes = await fetch(`${baseUrl}/api/devices/register`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          deviceId: stored.deviceId,
          platform,
          deviceLabel: isAndroidNative() ? "Cadux Android" : "Cadux Web",
          publicKeySpkiB64: stored.publicKeySpkiB64,
          identityKeySpkiB64: stored.identityKeySpkiB64,
          keySignatureB64,
          peerCertificate: {
            version: "cadux-device-cert-v1",
            uid: user.uid,
            targetHandle: chJson.targetHandle,
            identityKeyFingerprint: fp,
            publicKeySpkiB64: stored.publicKeySpkiB64,
            keyVersion,
            signatureB64: certSigB64,
          },
          keyVersion,
          challenge: chJson.challenge,
        }),
      });

      if (regRes.status === 409 && attempt === 0) {
        keyVersion += 1;
        const freshCh = await fetch(`${baseUrl}/api/devices/challenge`, {
          method: "POST",
          headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ action: "device_register", deviceId: stored.deviceId }),
        });
        if (freshCh.ok) {
          const freshJson = (await freshCh.json()) as { challenge: string; targetHandle: string };
          chJson.challenge = freshJson.challenge;
          chJson.targetHandle = freshJson.targetHandle;
          continue;
        }
      }

      if (!regRes.ok) {
        const errBody = (await regRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Device registration failed (${regRes.status}).`);
      }

      const regJson = (await regRes.json()) as { targetHandle: string };
      stored = {
        ...stored,
        keyVersion,
        targetHandle: regJson.targetHandle,
        registeredWorkerUrl: baseUrl,
        registeredAtMs: Date.now(),
      };
      await saveStoredKeys(stored);
      return { deviceId: stored.deviceId, targetHandle: stored.targetHandle };
    }

    throw new Error("Device key registration conflict.");
  })();

  inMemoryRegistrations.set(cacheKey, task);
  try {
    return await task;
  } catch (err) {
    inMemoryRegistrations.delete(cacheKey);
    throw err;
  }
}

export async function unregisterCurrentMediaDevice(user: User): Promise<void> {
  const baseUrl = resolveMediaWorkerBaseUrl();
  if (!baseUrl) return;
  const deviceId = getOrCreateDeviceId(user.uid);
  try {
    const idToken = await user.getIdToken();
    await fetch(`${baseUrl}/api/devices/unregister`, {
      method: "POST",
      headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId }),
    });
  } catch {
    // Best effort on sign-out.
  } finally {
    inMemoryRegistrations.delete(`${user.uid}:${baseUrl}`);
  }
}
