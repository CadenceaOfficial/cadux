import { activeFirebaseProjectId, emulatorRequested } from "../firebase/client";

export const DEFAULT_STAGING_MEDIA_WORKER_URL = "http://127.0.0.1:8787";
export const DEFAULT_PRODUCTION_MEDIA_WORKER_URL = "https://cadux-media-worker.cadenceaofficial-ai.workers.dev";

export function isSafeMediaWorkerUrl(rawUrl: string): boolean {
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

export function resolveMediaWorkerBaseUrl(): string {
  const configured = import.meta.env.VITE_MEDIA_WORKER_URL?.trim() ?? "";
  if (configured) {
    return isSafeMediaWorkerUrl(configured) ? configured.replace(/\/+$/, "") : "";
  }
  const isVitest = import.meta.env.MODE === "test" || Boolean(import.meta.env.VITEST);
  if (isVitest || emulatorRequested) {
    return "";
  }
  if (activeFirebaseProjectId === "cadux-22a5d") {
    return DEFAULT_PRODUCTION_MEDIA_WORKER_URL;
  }
  if (
    import.meta.env.VITE_BUILD_TARGET !== "production-release"
    && activeFirebaseProjectId === "cadux-staging"
    && typeof window !== "undefined"
  ) {
    const host = window.location.hostname;
    if (host === "127.0.0.1" || host === "localhost") {
      return DEFAULT_STAGING_MEDIA_WORKER_URL;
    }
  }
  return "";
}
