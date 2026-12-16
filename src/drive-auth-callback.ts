const CHANNEL_NAME = "cadux-drive-oauth-v1";

function runDriveOAuthCallback() {
  const titleEl = document.getElementById("drive-cb-title");
  const statusEl = document.getElementById("drive-cb-status");
  const hashRaw = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
  const queryRaw = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";
  const params = new URLSearchParams(hashRaw || queryRaw);

  const payload = {
    type: "cadux:drive-oauth-result",
    state: params.get("state") ?? "",
    accessToken: params.get("access_token") ?? "",
    expiresIn: Number(params.get("expires_in") ?? "3600"),
    scope: params.get("scope") ?? "",
    error: params.get("error") ?? "",
  };

  // Clear tokens from browser URL bar / history immediately.
  if (window.location.hash || window.location.search) {
    try {
      window.history.replaceState(null, "", window.location.pathname);
    } catch {
      // Ignore history restriction.
    }
  }

  let delivered = false;
  try {
    if (window.opener && window.opener !== window) {
      window.opener.postMessage(payload, window.location.origin);
      delivered = true;
    }
  } catch {
    // Fallback to BroadcastChannel below.
  }

  try {
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.postMessage(payload);
      channel.close();
      delivered = true;
    }
  } catch {
    // Ignore channel restriction.
  }

  if (payload.error) {
    if (titleEl) titleEl.textContent = "Authorization cancelled";
    if (statusEl) statusEl.textContent = "You can close this window and return to Cadux.";
  } else if (delivered && payload.accessToken) {
    if (titleEl) titleEl.textContent = "Google Drive connected";
    if (statusEl) statusEl.textContent = "This window will close automatically.";
    window.setTimeout(() => {
      try {
        window.close();
      } catch {
        // Ignore popup close block.
      }
    }, 250);
  } else {
    if (titleEl) titleEl.textContent = "Could not finish connection";
    if (statusEl) statusEl.textContent = "Please return to Cadux Settings and try connecting again.";
  }
}

runDriveOAuthCallback();
