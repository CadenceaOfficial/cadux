import { useEffect, useState } from "react";
import {
  checkAndroidUpdate,
  isAndroidNative,
  type AndroidUpdateInfo,
} from "../native/android";
import { formatMegabytes, useAndroidUpdateInstaller } from "../hooks/useAndroidUpdateInstaller";

export { formatMegabytes };

export function AndroidUpdateBanner() {
  const [update, setUpdate] = useState<AndroidUpdateInfo | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const { downloading, progressPercent, statusMessage, error, installUpdate } = useAndroidUpdateInstaller();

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

  const sizeLabel = formatMegabytes(update.assetSize);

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
            <div className="android-update-progress-fill" style={{ width: `${progressPercent ?? 100}%` }} />
          </div>
          <span className="small-note">{progressPercent !== null ? `Downloading… ${progressPercent}%` : "Downloading update…"}</span>
        </div>
      )}
      {statusMessage && <p className="small-note" role="status">{statusMessage}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="android-update-actions">
        <button className="btn btn--primary btn--sm" type="button" onClick={() => void installUpdate(update.downloadUrl, update.assetSize)} disabled={downloading}>
          {downloading ? "Downloading…" : "Update now"}
        </button>
        <button className="btn btn--ghost btn--sm" type="button" onClick={() => setDismissed(true)} disabled={downloading}>
          Later
        </button>
      </div>
    </aside>
  );
}
