import { useState } from "react";
import {
  downloadAndInstallAndroidUpdate,
  type AndroidUpdateProgress,
} from "../native/android";

export function formatMegabytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useAndroidUpdateInstaller() {
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<AndroidUpdateProgress | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");

  async function installUpdate(downloadUrl: string, assetSize: number) {
    if (!downloadUrl || downloading) return;
    setDownloading(true);
    setError("");
    setStatusMessage("");
    setProgress({ progress: 0, bytesDownloaded: 0, totalBytes: assetSize });
    try {
      const outcome = await downloadAndInstallAndroidUpdate(downloadUrl, (next) => setProgress(next));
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

  const progressPercent = progress && progress.progress >= 0 ? progress.progress : null;

  return {
    downloading,
    progressPercent,
    statusMessage,
    error,
    setStatusMessage,
    setError,
    installUpdate,
  };
}
