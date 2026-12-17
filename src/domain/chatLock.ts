const PBKDF2_ITERATIONS = 310_000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 60_000;
const ATTEMPT_WINDOW_MS = 5 * 60_000;

export interface ChatLockCredential {
  salt: string;
  verifier: string;
}

interface FailedAttemptState {
  attempts: number;
  windowStartedAt: number;
  blockedUntil: number;
}

type CryptoBytes = Uint8Array<ArrayBuffer>;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): CryptoBytes {
  if (!/^(?:[a-f0-9]{2})+$/i.test(hex)) throw new Error("Chat lock credential is invalid.");
  const pairs = hex.match(/.{2}/g) ?? [];
  const bytes: CryptoBytes = new Uint8Array(new ArrayBuffer(pairs.length));
  pairs.forEach((pair, index) => { bytes[index] = Number.parseInt(pair, 16); });
  return bytes;
}

function attemptStorageKey(userId: string, conversationId: string): string {
  return `cadux:chat-lock-attempts:v1:${userId}:${conversationId}`;
}

function readAttempts(userId: string, conversationId: string): FailedAttemptState {
  const raw = localStorage.getItem(attemptStorageKey(userId, conversationId));
  if (!raw) return { attempts: 0, windowStartedAt: Date.now(), blockedUntil: 0 };
  try {
    const value = JSON.parse(raw) as Partial<FailedAttemptState>;
    if (
      Number.isSafeInteger(value.attempts)
      && typeof value.windowStartedAt === "number"
      && typeof value.blockedUntil === "number"
    ) {
      if (Date.now() - value.windowStartedAt > ATTEMPT_WINDOW_MS && Date.now() >= value.blockedUntil) {
        return { attempts: 0, windowStartedAt: Date.now(), blockedUntil: 0 };
      }
      return value as FailedAttemptState;
    }
  } catch {
    // Discard malformed local attempt metadata.
  }
  localStorage.removeItem(attemptStorageKey(userId, conversationId));
  return { attempts: 0, windowStartedAt: Date.now(), blockedUntil: 0 };
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
}

async function deriveVerifier(password: string, salt: CryptoBytes): Promise<CryptoBytes> {
  if (!globalThis.crypto?.subtle) throw new Error("Secure chat locking is unavailable in this browser.");
  const material = await globalThis.crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    material,
    256,
  );
  return new Uint8Array(bits);
}

export async function createChatLockCredential(password: string): Promise<ChatLockCredential> {
  if (password.length < 8 || password.length > 128) {
    throw new Error("Use a chat password between 8 and 128 characters.");
  }
  if (!globalThis.crypto?.getRandomValues) throw new Error("Secure chat locking is unavailable in this browser.");
  const salt: CryptoBytes = new Uint8Array(new ArrayBuffer(16));
  globalThis.crypto.getRandomValues(salt);
  return {
    salt: bytesToHex(salt),
    verifier: bytesToHex(await deriveVerifier(password, salt)),
  };
}

export function assertChatLockAttemptsAllowed(userId: string, conversationId: string): void {
  const state = readAttempts(userId, conversationId);
  if (Date.now() < state.blockedUntil) {
    const seconds = Math.ceil((state.blockedUntil - Date.now()) / 1000);
    throw new Error(`Too many incorrect attempts. Try again in ${seconds} seconds.`);
  }
}

export async function verifyChatLockPassword(
  userId: string,
  conversationId: string,
  password: string,
  credential: ChatLockCredential,
): Promise<boolean> {
  assertChatLockAttemptsAllowed(userId, conversationId);
  const matches = constantTimeEqual(
    await deriveVerifier(password, hexToBytes(credential.salt)),
    hexToBytes(credential.verifier),
  );
  const key = attemptStorageKey(userId, conversationId);
  if (matches) {
    localStorage.removeItem(key);
    return true;
  }
  const previous = readAttempts(userId, conversationId);
  const attempts = previous.attempts + 1;
  localStorage.setItem(key, JSON.stringify({
    attempts,
    windowStartedAt: previous.windowStartedAt,
    blockedUntil: attempts >= MAX_FAILED_ATTEMPTS ? Date.now() + LOCKOUT_MS : 0,
  } satisfies FailedAttemptState));
  return false;
}
