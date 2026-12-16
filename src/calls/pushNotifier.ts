import type { User } from "firebase/auth";
import { emulatorRequested } from "../firebase/client";
import { recordConnectionDiagnostic } from "../firebase/connection";

export const DEFAULT_CADUX_PUSH_WORKER_URL = "https://cadux-push-worker.cadenceaofficial-ai.workers.dev";
const PUSH_REQUEST_TIMEOUT_MS = 5000;
const PUSH_RETRY_DELAY_MS = 600;

export function isSafePushWorkerUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    return (
      parsed.protocol === "http:"
      && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "10.0.2.2")
    );
  } catch {
    return false;
  }
}

export function resolvePushWorkerBaseUrl(): string {
  const configured = import.meta.env.VITE_PUSH_WORKER_URL?.trim() ?? "";
  const isVitest = import.meta.env.MODE === "test" || Boolean(import.meta.env.VITEST);
  const candidate = configured || (emulatorRequested || isVitest ? "" : DEFAULT_CADUX_PUSH_WORKER_URL);
  if (!candidate || !isSafePushWorkerUrl(candidate)) {
    return "";
  }
  return candidate.replace(/\/+$/, "");
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== "undefined") {
      window.setTimeout(resolve, ms);
    } else {
      setTimeout(resolve, ms);
    }
  });
}

async function postWorkerPushEvent(
  user: User | null | undefined,
  endpointPath: "/api/calls/incoming" | "/api/calls/status",
  callId: string,
): Promise<boolean> {
  const baseUrl = resolvePushWorkerBaseUrl();
  const cleanCallId = callId.trim();
  if (!baseUrl || !user || typeof user.getIdToken !== "function" || !cleanCallId || typeof fetch !== "function") {
    return false;
  }

  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  let lastCode = "unknown";
  let lastMessage = "Push worker request failed.";

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller
      ? (typeof window !== "undefined"
          ? window.setTimeout(() => controller.abort(), PUSH_REQUEST_TIMEOUT_MS)
          : (setTimeout(() => controller.abort(), PUSH_REQUEST_TIMEOUT_MS) as unknown as number))
      : null;

    try {
      const idToken = await user.getIdToken();
      if (!idToken) {
        return false;
      }

      console.info(JSON.stringify({
        event: "call_delivery_stage",
        stage: "worker_request_sent",
        callId: cleanCallId,
        wallMs: Date.now(),
        elapsedMs: Math.round(typeof performance !== "undefined" ? performance.now() : 0),
        attempt,
      }));
      const response = await fetch(`${baseUrl}${endpointPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ callId: cleanCallId }),
        ...(controller ? { signal: controller.signal } : {}),
      });

      if (response.ok) {
        console.info(JSON.stringify({
          event: "call_delivery_stage",
          stage: "worker_response_received",
          callId: cleanCallId,
          wallMs: Date.now(),
          durationMs: Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt)),
          status: response.status,
        }));
        return true;
      }

      lastCode = `http-${response.status}`;
      lastMessage = `Push worker returned HTTP ${response.status}.`;
      // Do not retry deterministic 4xx client/auth errors.
      if (response.status >= 400 && response.status < 500) {
        break;
      }
    } catch (error) {
      lastCode = error instanceof Error && error.name === "AbortError" ? "timeout" : "network";
      lastMessage = error instanceof Error ? error.message : "Push worker network error.";
    } finally {
      if (timer !== null) {
        if (typeof window !== "undefined") {
          window.clearTimeout(timer);
        } else {
          clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
        }
      }
    }

    if (attempt === 1) {
      await waitMs(PUSH_RETRY_DELAY_MS);
    }
  }

  recordConnectionDiagnostic({
    stage: "webrtc-call",
    status: "error",
    attempt: 2,
    durationMs: Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt)),
    code: endpointPath === "/api/calls/incoming" ? `push-incoming-${lastCode}` : `push-status-${lastCode}`,
    message: lastMessage,
  });
  return false;
}

export async function notifyIncomingCallPush(user: User | null | undefined, callId: string): Promise<boolean> {
  return postWorkerPushEvent(user, "/api/calls/incoming", callId);
}

export async function notifyCallStatusPush(user: User | null | undefined, callId: string): Promise<boolean> {
  return postWorkerPushEvent(user, "/api/calls/status", callId);
}
