import type { CallHistoryStatus, CallRecord, CallStatus, CallType } from "./models";

export const CALL_RING_TIMEOUT_MS = 42_000;
export const CALL_CONNECT_TIMEOUT_MS = 22_000;
export const CALL_RECONNECT_GRACE_MS = 15_000;

export const DEFAULT_STUN_SERVERS = [
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
] as const;

export function isCallTerminal(status: CallStatus | undefined | null): boolean {
  return status === "rejected"
    || status === "cancelled"
    || status === "missed"
    || status === "ended"
    || status === "failed";
}

export function isCallActive(status: CallStatus | undefined | null): boolean {
  return status === "ringing" || status === "accepted";
}

export function classifyCallHistoryStatus(
  call: Pick<CallRecord, "callerId" | "calleeId" | "status">,
  currentUid: string,
): CallHistoryStatus {
  if (call.status === "rejected") return "rejected";
  if (call.status === "missed") return "missed";
  if (call.status === "cancelled" && call.calleeId === currentUid) return "missed";
  return call.callerId === currentUid ? "outgoing" : "incoming";
}

export function formatCallDuration(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${minutes}:${pad(seconds)}`;
}

export function parseStunServerUrls(rawValue?: string | null): string[] {
  const candidates = (rawValue ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => /^stuns?:[^\s]+$/i.test(entry));
  return candidates.length > 0 ? candidates : [...DEFAULT_STUN_SERVERS];
}

export function sanitizeIceServers(input: unknown): RTCIceServer[] {
  if (!Array.isArray(input)) return [];
  const clean: RTCIceServer[] = [];
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const raw = item as { urls?: unknown; username?: unknown; credential?: unknown };
    const urls = Array.isArray(raw.urls)
      ? raw.urls.filter((entry): entry is string => typeof entry === "string" && /^(?:stuns?|turns?):[^\s]+$/i.test(entry.trim()))
      : typeof raw.urls === "string" && /^(?:stuns?|turns?):[^\s]+$/i.test(raw.urls.trim())
        ? [raw.urls.trim()]
        : [];
    if (urls.length === 0) continue;
    const entry: RTCIceServer = { urls: urls.length === 1 ? urls[0] : urls };
    if (typeof raw.username === "string" && raw.username.trim()) entry.username = raw.username.trim();
    if (typeof raw.credential === "string" && raw.credential.trim()) entry.credential = raw.credential.trim();
    clean.push(entry);
  }
  return clean;
}

export function mapMediaPermissionError(error: unknown, callType: CallType): { code: string; message: string } {
  const errName = typeof error === "object" && error !== null && "name" in error
    ? String((error as { name?: unknown }).name ?? "")
    : "";
  const errCode = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  const errMessage = error instanceof Error ? error.message : String(error ?? "");
  const mediaLabel = callType === "video" ? "camera and microphone" : "microphone";

  if (errName === "FirebaseError" && errCode === "permission-denied") {
    return {
      code: "signaling-denied",
      message: "You do not have permission to start or answer this call.",
    };
  }

  if (
    errName === "NotAllowedError"
    || errName === "PermissionDeniedError"
    || errName === "permission-denied"
    || (errName !== "FirebaseError" && /permission/i.test(errMessage))
  ) {
    return {
      code: "permission-denied",
      message: `Cadux needs ${mediaLabel} access so the other person can ${callType === "video" ? "hear and see you" : "hear you"}. Allow permission in your browser or device settings and try again.`,
    };
  }
  if (errName === "NotFoundError" || errName === "DevicesNotFoundError") {
    return {
      code: "device-not-found",
      message: callType === "video"
        ? "No working camera or microphone was found on this device."
        : "No working microphone was found on this device.",
    };
  }
  if (errName === "NotReadableError" || errName === "TrackStartError") {
    return {
      code: "device-busy",
      message: `Your ${mediaLabel} is currently in use by another app. Close the other app and try again.`,
    };
  }
  if (errName === "OverconstrainedError") {
    return {
      code: "overconstrained",
      message: "The requested camera configuration is unavailable on this device.",
    };
  }
  if (errName === "SecurityError" || /secure context|https/i.test(errMessage)) {
    return {
      code: "insecure-context",
      message: "Calling requires a secure HTTPS context or Android app environment.",
    };
  }
  return {
    code: errName || "media-unavailable",
    message: errMessage || `Unable to access your ${mediaLabel} for this call.`,
  };
}
