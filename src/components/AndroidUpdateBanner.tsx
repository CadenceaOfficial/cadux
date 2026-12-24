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
  const { opening, statusMessage, error, openUpdatePage } = useAndroidUpdateInstaller();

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
  const releaseTargetUrl = update.htmlUrl || update.downloadUrl;

  return (
    <aside className="android-update-banner" role="region" aria-label="App update available">
      <div className="android-update-copy">
        <strong>Update available: {update.latestVersion}</strong>
        <span>
          Installed: {update.currentVersion}
          {sizeLabel ? ` · ${sizeLabel}` : ""}
        </span>
      </div>
      {statusMessage && <p className="small-note" role="status">{statusMessage}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="android-update-actions">
        <button className="btn btn--primary btn--sm" type="button" onClick={() => void openUpdatePage(releaseTargetUrl)} disabled={opening}>
          {opening ? "Opening…" : "Download"}
        </button>
        <button className="btn btn--ghost btn--sm" type="button" onClick={() => setDismissed(true)} disabled={opening}>
          Later
        </button>
      </div>
    </aside>
  );
}
