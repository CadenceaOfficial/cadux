const PBKDF2_ITERATIONS = 310_000;
const ENVELOPE_VERSION = "cadux-enc-v1";

export interface EncryptedBackupEnvelope {
  format: typeof ENVELOPE_VERSION;
  algorithm: "AES-256-GCM";
  kdf: "PBKDF2-SHA256";
  iterations: number;
  saltB64: string;
  ivB64: string;
  plaintextSha256: string;
  ciphertextB64: string;
}

function getSubtleCrypto(): SubtleCrypto {
  const subtle = typeof globalThis !== "undefined" ? globalThis.crypto?.subtle : undefined;
  if (!subtle) {
    throw new Error("Web Crypto AES-GCM is unavailable in this browser environment.");
  }
  return subtle;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await getSubtleCrypto().digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function generateBackupRecoveryKey(): string {
  const bytes = new Uint8Array(24);
  if (typeof globalThis === "undefined" || !globalThis.crypto?.getRandomValues) {
    throw new Error("CSPRNG is unavailable to generate a backup recovery key.");
  }
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.match(/.{1,6}/g)?.join("-") ?? hex;
}

async function deriveAesGcmKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const keyMaterial = await subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: saltCopy,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    usages,
  );
}

export async function encryptBytesForBackup(
  plaintext: Uint8Array,
  passphrase: string,
): Promise<EncryptedBackupEnvelope> {
  const normalizedKey = passphrase.trim();
  if (normalizedKey.length < 8) {
    throw new Error("Backup passphrase / recovery key must be at least 8 characters.");
  }
  const subtle = getSubtleCrypto();
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);

  const plaintextCopy = new Uint8Array(plaintext.byteLength);
  plaintextCopy.set(plaintext);
  const plaintextSha256 = await sha256Hex(plaintextCopy);
  const aesKey = await deriveAesGcmKey(normalizedKey, salt, PBKDF2_ITERATIONS, ["encrypt"]);
  const cipherBuffer = await subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plaintextCopy);

  return {
    format: ENVELOPE_VERSION,
    algorithm: "AES-256-GCM",
    kdf: "PBKDF2-SHA256",
    iterations: PBKDF2_ITERATIONS,
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv),
    plaintextSha256,
    ciphertextB64: bytesToBase64(new Uint8Array(cipherBuffer)),
  };
}

export async function decryptBytesFromBackup(
  envelope: EncryptedBackupEnvelope,
  passphrase: string,
): Promise<Uint8Array> {
  const normalizedKey = passphrase.trim();
  if (!normalizedKey) {
    throw new Error("Enter your backup passphrase or recovery key to decrypt this backup.");
  }
  if (!envelope || envelope.format !== ENVELOPE_VERSION || envelope.algorithm !== "AES-256-GCM") {
    throw new Error("Unsupported or corrupted encrypted backup format.");
  }
  const salt = base64ToBytes(envelope.saltB64);
  const iv = base64ToBytes(envelope.ivB64);
  const ciphertext = base64ToBytes(envelope.ciphertextB64);
  const subtle = getSubtleCrypto();
  const aesKey = await deriveAesGcmKey(normalizedKey, salt, envelope.iterations || PBKDF2_ITERATIONS, ["decrypt"]);
  try {
    const ivCopy = new Uint8Array(iv.byteLength);
    ivCopy.set(iv);
    const cipherCopy = new Uint8Array(ciphertext.byteLength);
    cipherCopy.set(ciphertext);
    const plainBuffer = await subtle.decrypt({ name: "AES-GCM", iv: ivCopy }, aesKey, cipherCopy);
    const plainBytes = new Uint8Array(plainBuffer);
    const actualHash = await sha256Hex(plainBytes);
    if (envelope.plaintextSha256 && actualHash !== envelope.plaintextSha256) {
      throw new Error("Backup integrity checksum mismatch after decryption.");
    }
    return plainBytes;
  } catch (error) {
    if (error instanceof Error && error.message.includes("checksum")) throw error;
    throw new Error("Incorrect backup passphrase / recovery key or corrupted backup data.");
  }
}

export function isEncryptedBackupEnvelope(candidate: unknown): candidate is EncryptedBackupEnvelope {
  if (!candidate || typeof candidate !== "object") return false;
  const record = candidate as Record<string, unknown>;
  return record.format === ENVELOPE_VERSION
    && record.algorithm === "AES-256-GCM"
    && typeof record.ciphertextB64 === "string"
    && typeof record.ivB64 === "string"
    && typeof record.saltB64 === "string";
}
