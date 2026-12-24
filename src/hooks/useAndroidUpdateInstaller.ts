import { useState } from "react";
import { openAndroidReleasePage } from "../native/android";

export function formatMegabytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function useAndroidUpdateInstaller() {
  const [opening, setOpening] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [error, setError] = useState("");

  async function openUpdatePage(releaseUrl: string) {
    if (opening) return;
    setOpening(true);
    setError("");
    setStatusMessage("");
    try {
      const outcome = await openAndroidReleasePage(releaseUrl);
      if (outcome.opened) {
        setStatusMessage("Opened GitHub Releases in your browser. Download the APK there and install it to update Cadux.");
      }
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "Could not open GitHub Releases in your browser.");
    } finally {
      setOpening(false);
    }
  }

  return {
    opening,
    statusMessage,
    error,
    setStatusMessage,
    setError,
    openUpdatePage,
  };
}
