import { useEffect, useState } from "react";
import {
  checkAndroidUpdate,
  downloadAndInstallAndroidUpdate,
  isAndroidNative,
  type AndroidUpdateInfo,
  type AndroidUpdateProgress,
} from "../native/android";

export function formatMegabytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AndroidUpdateBanner() {
  const [update, setUpdate] = useState<AndroidUpdateInfo | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<AndroidUpdateProgress | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isAndroidNative()) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void checkAndroidUpdate()
        .then((info) => {
          if (!cancelled && info?.updateAvailable) setUpdate(info);
        })
        .catch(() => undefined);
    }, 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  if (!isAndroidNative() || !update || dismissed) return null;

  async function installUpdate() {
    if (!update || downloading) return;
    setDownloading(true);
    setError("");
    setStatusMessage("");
    setProgress({ progress: 0, bytesDownloaded: 0, totalBytes: update.assetSize });
    try {
      const outcome = await downloadAndInstallAndroidUpdate(update.downloadUrl, (next) => setProgress(next));
      setStatusMessage(
        outcome === "permission_requested"
          ? "Allow Cadux to install app updates in Android settings; installation will resume automatically."
          : "Android installer opened.",
      );
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "Could not download the update.");
    } finally {
      setDownloading(false);
    }
  }

  const sizeLabel = formatMegabytes(update.assetSize);
  const pct = progress && progress.progress >= 0 ? progress.progress : null;

  return (
    <aside className="android-update-banner" role="region" aria-label="App update available">
      <div className="android-update-copy">
        <strong>Update available: {update.latestVersion}</strong>
        <span>
          Installed: {update.currentVersion}
          {sizeLabel ? ` · ${sizeLabel}` : ""}
        </span>
      </div>
      {downloading && (
        <div className="android-update-progress-wrap" aria-live="polite">
          <div className="android-update-progress-track">
            <div className="android-update-progress-fill" style={{ width: `${pct ?? 100}%` }} />
          </div>
          <span className="small-note">{pct !== null ? `Downloading… ${pct}%` : "Downloading update…"}</span>
        </div>
      )}
      {statusMessage && <p className="small-note" role="status">{statusMessage}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="android-update-actions">
        <button className="btn btn--primary btn--sm" type="button" onClick={() => void installUpdate()} disabled={downloading}>
          {downloading ? "Downloading…" : "Update now"}
        </button>
        <button className="btn btn--ghost btn--sm" type="button" onClick={() => setDismissed(true)} disabled={downloading}>
          Later
        </button>
      </div>
    </aside>
  );
}
