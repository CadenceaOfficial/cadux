import { initializeApp } from "firebase/app";
import { GoogleAuthProvider, browserSessionPersistence, getAuth, setPersistence, signInWithPopup } from "firebase/auth";
import "./styles/app.css";
import caduxLogo from "../assets/cadux-logo.png";

interface BridgeConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  messagingSenderId: string;
  theme?: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" };
    return map[char] ?? char;
  });
}

function renderBridge() {
  const root = document.getElementById("auth-bridge-root");
  if (!root) return;

  const params = new URLSearchParams(window.location.search);
  const state = params.get("state")?.trim() ?? "";
  const requestedTheme = params.get("theme") === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = requestedTheme;

  if (!state) {
    root.innerHTML = `
      <main class="auth-page">
        <section class="auth-card">
          <div class="auth-card-top">
            <span class="auth-brand"><img class="brand-logo-image" src="${escapeHtml(caduxLogo)}" alt="Cadux logo" /></span>
          </div>
          <p class="eyebrow">Android authentication</p>
          <h1>Open from <em>Cadux.</em></h1>
          <p class="auth-lede">This Google sign-in bridge must be launched from the Cadux Android app.</p>
          <a class="btn btn--primary" href="/app/login">Go to web login</a>
        </section>
      </main>
    `;
    return;
  }

  const cancelHref = `cadux://auth-cancel?state=${encodeURIComponent(state)}`;
  const completeHref = `cadux://auth-complete?state=${encodeURIComponent(state)}`;

  root.innerHTML = `
    <main class="auth-page">
      <div class="auth-background-mark" aria-hidden="true">C</div>
      <section class="auth-card" aria-labelledby="bridge-title">
        <div class="auth-card-top">
          <span class="auth-brand"><img class="brand-logo-image" src="${escapeHtml(caduxLogo)}" alt="Cadux logo" /></span>
        </div>
        <p class="eyebrow">Cadux Android</p>
        <h1 id="bridge-title">Continue with <em>Google.</em></h1>
        <p class="auth-lede" id="bridge-lede">Tap below to choose your Google account in Chrome and return directly to the Cadux app.</p>
        <button class="google-sign-in" type="button" id="bridge-signin-btn">
          <svg class="google-mark" viewBox="0 0 48 48" aria-hidden="true">
            <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.1h6.6c3.9-3.6 6.1-8.8 6.1-15Z"/>
            <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.6-5.1c-1.8 1.2-4.1 2-6.9 2-5.3 0-9.8-3.6-11.4-8.5H5.8v5.3A20 20 0 0 0 24 44Z"/>
            <path fill="#FBBC05" d="M12.6 27.5a12 12 0 0 1 0-7v-5.3H5.8a20 20 0 0 0 0 17.6l6.8-5.3Z"/>
            <path fill="#EA4335" d="M24 12c3 0 5.7 1 7.8 3.1l5.8-5.8C34.1 6.1 29.5 4 24 4A20 20 0 0 0 5.8 15.2l6.8 5.3C14.2 15.6 18.7 12 24 12Z"/>
          </svg>
          <span id="bridge-btn-label">Continue with Google</span>
        </button>
        <p class="form-error" id="bridge-error" role="alert" hidden></p>
        <div id="bridge-return-wrap" hidden style="margin-top: 16px;">
          <a class="btn btn--primary" style="width: 100%; justify-content: center;" href="${escapeHtml(completeHref)}" id="bridge-return-link">Return to Cadux</a>
        </div>
        <a class="auth-back-link" href="${escapeHtml(cancelHref)}" id="bridge-cancel-link">Cancel and return to Cadux</a>
      </section>
    </main>
  `;

  const button = document.getElementById("bridge-signin-btn") as HTMLButtonElement | null;
  const label = document.getElementById("bridge-btn-label");
  const errorBox = document.getElementById("bridge-error") as HTMLParagraphElement | null;
  const lede = document.getElementById("bridge-lede");
  const returnWrap = document.getElementById("bridge-return-wrap") as HTMLDivElement | null;
  if (!button || !label || !errorBox || !lede || !returnWrap) return;

  let authPromise: Promise<ReturnType<typeof getAuth>> | null = null;
  const loadAuth = async () => {
    const response = await fetch(`/__cadux_auth_config?state=${encodeURIComponent(state)}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load Cadux authentication configuration.");
    const config = (await response.json()) as BridgeConfig;
    const app = initializeApp({
      apiKey: config.apiKey,
      authDomain: config.authDomain,
      projectId: config.projectId,
      appId: config.appId,
      messagingSenderId: config.messagingSenderId,
    }, `cadux-bridge-${state.slice(0, 12)}`);
    const auth = getAuth(app);
    await setPersistence(auth, browserSessionPersistence);
    return auth;
  };

  authPromise = loadAuth().catch((error) => {
    errorBox.hidden = false;
    errorBox.textContent = error instanceof Error ? error.message : "Could not initialize Google sign-in.";
    button.disabled = true;
    throw error;
  });

  button.addEventListener("click", async () => {
    button.disabled = true;
    label.textContent = "Opening Google sign-in…";
    errorBox.hidden = true;
    errorBox.textContent = "";

    try {
      const auth = await authPromise!;
      const provider = new GoogleAuthProvider();
      provider.addScope("openid");
      provider.addScope("profile");
      provider.addScope("email");
      provider.setCustomParameters({ prompt: "select_account" });
      const result = await signInWithPopup(auth, provider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      const idToken = credential?.idToken ?? "";
      const accessToken = credential?.accessToken ?? "";
      if (!idToken && !accessToken) {
        throw new Error("Google sign-in did not return an OAuth token.");
      }

      const callbackResponse = await fetch("/__cadux_auth_callback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state, idToken, accessToken }),
      });
      if (!callbackResponse.ok) {
        throw new Error("Could not return the Google sign-in result to Cadux.");
      }

      lede.textContent = "Google account verified. Returning to Cadux…";
      label.textContent = "Signed in";
      returnWrap.hidden = false;
      window.location.href = completeHref;
    } catch (caught) {
      const code = typeof caught === "object" && caught !== null && "code" in caught ? String(caught.code) : "";
      const message = code.includes("popup-closed-by-user")
        ? "Google sign-in was closed before finishing. Tap Continue with Google to try again."
        : code.includes("popup-blocked")
          ? "Chrome blocked the sign-in popup. Allow popups for localhost or tap Continue with Google again."
          : caught instanceof Error && caught.message
            ? caught.message
            : "Google sign-in could not be completed. Please try again.";
      errorBox.hidden = false;
      errorBox.textContent = message;
      button.disabled = false;
      label.textContent = "Continue with Google";
    }
  });
}

renderBridge();
