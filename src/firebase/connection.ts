import type { User } from "firebase/auth";
import type { Unsubscribe } from "firebase/firestore";

export type ConnectionStage =
  | "firebase-init"
  | "auth-restore"
  | "token-refresh"
  | "account-check"
  | "firestore-sync"
  | "notifications"
  | "webrtc-ice"
  | "webrtc-call";

export interface ConnectionDiagnosticEntry {
  timestamp: string;
  stage: ConnectionStage;
  status: "ok" | "retry" | "error";
  durationMs: number;
  attempt: number;
  code?: string;
  message?: string;
}

const MAX_DIAGNOSTIC_ENTRIES = 25;
const diagnosticLog: ConnectionDiagnosticEntry[] = [];
const tokenRefreshInFlight = new Map<string, Promise<string | null>>();

function extractErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  if (error instanceof Error && error.name) return error.name;
  return "unknown";
}

function redactSensitiveText(raw: string): string {
  return raw
    .replace(/([?&](?:token|key|access_token|id_token|refresh_token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [redacted]")
    .slice(0, 180);
}

function extractSafeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return redactSensitiveText(error.message);
  }
  return typeof error === "string" ? redactSensitiveText(error) : "Unknown error";
}

export function recordConnectionDiagnostic(entry: Omit<ConnectionDiagnosticEntry, "timestamp">): void {
  const stamped: ConnectionDiagnosticEntry = {
    ...entry,
    message: typeof entry.message === "string" ? redactSensitiveText(entry.message) : entry.message,
    timestamp: new Date().toISOString(),
  };
  diagnosticLog.push(stamped);
  if (diagnosticLog.length > MAX_DIAGNOSTIC_ENTRIES) {
    diagnosticLog.splice(0, diagnosticLog.length - MAX_DIAGNOSTIC_ENTRIES);
  }
  if (entry.status === "error") {
    console.warn("[cadux:conn]", stamped.stage, stamped.code ?? "error", `${stamped.durationMs}ms`, stamped.message ?? "");
  } else if (import.meta.env.DEV && entry.status === "retry") {
    console.info("[cadux:conn]", stamped.stage, `retry #${stamped.attempt}`, stamped.code ?? "", `${stamped.durationMs}ms`);
  }
}

export function getRecentConnectionDiagnostics(): ConnectionDiagnosticEntry[] {
  return [...diagnosticLog];
}

export function clearConnectionDiagnostics(): void {
  diagnosticLog.length = 0;
}

export function isTransientConnectionError(error: unknown): boolean {
  const code = extractErrorCode(error).toLowerCase();
  const message = error instanceof Error ? error.message.toLowerCase() : String(error ?? "").toLowerCase();

  if (code.includes("permission-denied") || code.includes("unauthenticated") || code.includes("invalid-argument")) {
    return false;
  }
  return (
    code.includes("unavailable")
    || code.includes("deadline-exceeded")
    || code.includes("network-request-failed")
    || code.includes("internal-error")
    || code.includes("cancelled")
    || code.includes("aborted")
    || code.includes("resource-exhausted")
    || code.includes("cadux/timeout")
    || message.includes("client is offline")
    || message.includes("failed to get document")
    || message.includes("network")
    || message.includes("timed out")
    || message.includes("timeout")
    || message.includes("fetch")
  );
}

export class ConnectionTimeoutError extends Error {
  readonly code = "cadux/timeout";

  constructor(stage: string, timeoutMs: number) {
    super(`${stage} timed out after ${timeoutMs}ms.`);
    this.name = "ConnectionTimeoutError";
  }
}

export function computeBackoffWithJitter(attemptIndex: number, baseDelayMs = 450, maxDelayMs = 6000): number {
  const capped = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.max(0, attemptIndex)));
  // Full jitter reduces thundering-herd retries across recovering mobile clients.
  const jittered = Math.round(capped * (0.45 + Math.random() * 0.55));
  return Math.max(150, Math.min(maxDelayMs, jittered));
}

export async function withConnectionTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  stage: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(new ConnectionTimeoutError(stage, timeoutMs));
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryOptions {
  stage: ConnectionStage;
  maxAttempts?: number;
  timeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  shouldRetry?: (error: unknown) => boolean;
}

export async function runWithConnectionRecovery<T>(
  operation: (attempt: number) => Promise<T>,
  {
    stage,
    maxAttempts = 3,
    timeoutMs = 8500,
    baseDelayMs = 450,
    maxDelayMs = 5000,
    signal,
    shouldRetry = isTransientConnectionError,
  }: RetryOptions,
): Promise<T> {
  const overallStart = performance.now();
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const attemptStart = performance.now();
    try {
      const result = await withConnectionTimeout(operation(attempt), timeoutMs, stage, signal);
      recordConnectionDiagnostic({
        stage,
        status: "ok",
        attempt,
        durationMs: Math.round(performance.now() - overallStart),
      });
      return result;
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw error;
      }
      lastError = error;
      const canRetry = attempt < maxAttempts && shouldRetry(error);
      recordConnectionDiagnostic({
        stage,
        status: canRetry ? "retry" : "error",
        attempt,
        durationMs: Math.round(performance.now() - attemptStart),
        code: extractErrorCode(error),
        message: extractSafeErrorMessage(error),
      });
      if (!canRetry) throw error;
      const delayMs = computeBackoffWithJitter(attempt - 1, baseDelayMs, maxDelayMs);
      await waitAbortable(delayMs, signal);
    }
  }

  throw lastError;
}

/**
 * Serializes Firebase ID token reads/refreshes per UID so startup, Auth checks,
 * and Firestore calls do not race on simultaneous refresh requests.
 */
export async function refreshAuthTokenSafely(
  user: User,
  options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<string | null> {
  if (typeof user.getIdToken !== "function") return null;
  const forceRefresh = options.forceRefresh ?? false;
  const key = `${user.uid}:${forceRefresh ? "force" : "cached"}`;
  const existing = tokenRefreshInFlight.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      return await runWithConnectionRecovery(
        () => user.getIdToken(forceRefresh),
        {
          stage: "token-refresh",
          maxAttempts: typeof navigator !== "undefined" && navigator.onLine === false ? 1 : 2,
          timeoutMs: 6500,
          baseDelayMs: 350,
          maxDelayMs: 2500,
          signal: options.signal,
        },
      );
    } catch {
      // Cached session validation can continue via getIdToken(false) if offline or transiently throttled.
      if (forceRefresh) {
        try {
          return await withConnectionTimeout(user.getIdToken(false), 3000, "token-fallback", options.signal);
        } catch {
          return null;
        }
      }
      return null;
    } finally {
      tokenRefreshInFlight.delete(key);
    }
  })();

  tokenRefreshInFlight.set(key, task);
  return task;
}

export function isOfflineBrowser(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Wraps a Firestore real-time subscription with bounded jittered retries on
 * transient network disconnections and immediate retry on browser/native resume.
 */
export function subscribeWithReconnect(
  attach: (onReconnectError: (error: Error) => void) => Unsubscribe,
  onFatalError: (error: Error) => void,
  contextLabel: string,
): Unsubscribe {
  let active = true;
  let retryTimer: number | null = null;
  let attempt = 0;
  let currentUnsub: Unsubscribe = () => undefined;

  const clearTimer = () => {
    if (retryTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const start = () => {
    if (!active) return;
    clearTimer();
    try {
      currentUnsub();
    } catch {
      // Ignore cleanup errors on superseded listeners.
    }
    currentUnsub = attach((error) => {
      if (!active) return;
      if (isTransientConnectionError(error) && attempt < 6) {
        attempt += 1;
        const delayMs = computeBackoffWithJitter(attempt - 1, 600, 12000);
        recordConnectionDiagnostic({
          stage: "firestore-sync",
          status: "retry",
          attempt,
          durationMs: delayMs,
          code: extractErrorCode(error),
          message: `${contextLabel}: ${error.message}`,
        });
        clearTimer();
        if (typeof window !== "undefined") {
          retryTimer = window.setTimeout(start, delayMs);
        } else {
          onFatalError(error);
        }
        return;
      }
      recordConnectionDiagnostic({
        stage: "firestore-sync",
        status: "error",
        attempt: Math.max(1, attempt),
        durationMs: 0,
        code: extractErrorCode(error),
        message: `${contextLabel}: ${error.message}`,
      });
      onFatalError(error);
    });
  };

  const onNetworkOrResume = () => {
    if (!active || retryTimer === null) return;
    start();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", onNetworkOrResume);
    window.addEventListener("cadux:app-resume", onNetworkOrResume);
  }

  start();

  return () => {
    active = false;
    clearTimer();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", onNetworkOrResume);
      window.removeEventListener("cadux:app-resume", onNetworkOrResume);
    }
    currentUnsub();
  };
}
