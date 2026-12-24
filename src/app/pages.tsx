import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { updateProfile } from "firebase/auth";
import { Timestamp } from "firebase/firestore";
import { accountDeletionEnabled, activeFirebaseProjectId, firebaseConfigError } from "../firebase/client";
import { CaduxTestModeBanner } from "../components/CaduxTestModeBanner";
import { connectGoogleAccountForPhoto, extractGoogleProfileInfo, reauthenticateWithGoogle } from "../firebase/auth";
import { deleteCaduxAccount } from "../firebase/account-deletion";
import { createChatLockCredential, verifyChatLockPassword } from "../domain/chatLock";
import {
  CHAT_THEME_PRESETS,
  getChatThemeCssVars,
  getChatThemePreset,
  loadConversationChatTheme,
  saveConversationChatTheme,
  type ChatThemeId,
} from "../domain/chatThemes";
import {
  applySwipeEdgeResistance,
  computeHeaderCollapseProgress,
  isSwipeOriginExcluded,
  resolveSwipeSectionIndex,
  resolveTouchAxisLock,
  SIDEBAR_SECTION_ORDER,
  type SwipeAxisLock,
} from "../domain/sidebarGestures";
import { AccountMenuSlot, dispatchNotificationPreferencesChanged, useAppShell } from "./AppFrame";
import {
  changeUsername,
  checkDirectUsername,
  checkUsernameAvailability,
  collectNoteConnections,
  completeOnboarding,
  createDirectConversation,
  createGroupConversation,
  deleteMessage,
  deleteNote,
  getUserProfile,
  getUserSettings,
  hideMessageForMe,
  markConversationRead,
  publishNote,
  removeConversationNickname,
  saveConversationMuteState,
  saveConversationLockCredential,
  removeConversationLock,
  deleteConversationForUser,
  restoreConversationForUser,
  saveNotificationSettings,
  subscribeUserProfile,
  updateGoogleProfileAvatar,
  updateProfileAvatar,
  saveConversationNickname,
  saveTheme,
  sendMessage,
  subscribeConnectedNotes,
  subscribeConversations,
  subscribeMessageById,
  subscribeConversationReadReceipts,
  subscribeMessages,
  subscribeConversationViewStates,
  syncNoteConnections,
  updateDisappearingDuration,
  updateUserProfile,
  type StartChatErrorCode,
} from "../firebase/firestore";
import { isAdultOn, isCalendarDate, parseBirthDate } from "../domain/age";
import { isValidGooglePhotoUrl } from "../domain/avatars";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION } from "../domain/policies";
import { createClientMessageId, type AvatarSource, type ChatMessage, type Conversation, type ConversationReadReceipt, type MessageReplyMetadata, type ThemeName, type UserNote, type UserProfile } from "../domain/models";
import {
  enqueueOutboxSend,
  getOutboxMessages,
  reconcileOutboxWithServerMessages,
  removeOutboxMessage,
  subscribeOutbox,
  type OutboxMessage,
} from "../firebase/outbox";
import type { NoteColorId } from "../domain/notes";
import type { ConversationViewState } from "../firebase/firestore";
import { normalizeUsername, PROFILE_AVATARS, suggestUsernames, usernameValidationError, type ProfileAvatar } from "../domain/usernames";
import { useAuth } from "../context/AuthContext";
import { useOptionalCall } from "../context/CallContext";
import { useOptionalTheme, useTheme } from "../context/ThemeContext";
import { Icon } from "../components/Icon";
import { AvatarBadge } from "../components/AvatarBadge";
import { CaduxLoader } from "../components/CaduxLoader";
import { CaduxNotesSection, type ConnectedNotePeer } from "../components/CaduxNotes";
import { CallHistoryPanel } from "../components/CallHistoryPanel";
import { EmojiPicker } from "../components/EmojiPicker";
import {
  DetailsSharedMediaSection,
  MediaLightbox,
  MediaMessageRow,
  MediaUploadRow,
} from "../components/MediaComponents";
import { StorageBackupSection } from "../components/StorageBackupSection";
import { subscribeConversationMedia } from "../firebase/mediaFirestore";
import { formatBytes, inferMediaCategoryFromMime, validateClientMediaFile, type MediaDownloadJob, type MediaMessage, type MediaUploadJob } from "../domain/media";
import { resolveMediaWorkerBaseUrl } from "../media/mediaConfig";
import { ensureMediaDeviceRegistered } from "../media/mediaDevice";
import { deleteLocalMediaEntry, getLocalMediaEntry, saveOrOpenDownloadedMedia, type LocalMediaEntry } from "../media/mediaLocalStore";
import {
  cancelMediaUpload,
  deleteMediaForEveryone,
  dismissMediaUpload,
  enqueueMediaDownload,
  enqueueMediaUpload,
  reconcilePendingConversationMedia,
  retryMediaUpload,
  subscribeDownloadJobs,
  subscribeLocalMediaUpdates,
  subscribeUploadJobs,
  type QueuedMediaInput,
} from "../media/mediaQueue";
import { getArchivedMessagesForConversation } from "../backup/archiveStore";
import type { BackedUpMessageRecord } from "../backup/backupTypes";
import { useMediaMatches } from "../hooks/useMediaMatches";
import { ROUTES } from "../routes";
import {
  getSystemNotificationPermissionStatus,
  loadNotificationPreferences,
  persistNotifiedMessageMap,
  loadNotifiedMessageMap,
  registerCurrentDevicePushToken,
  requestSystemNotificationPermission,
  saveLocalConversationMute,
  saveLocalNotificationPreferences,
} from "../notifications/messageNotifications";
import {
  checkAndroidUpdate,
  convertAndroidFileSrc,
  enqueueAndroidBackgroundMediaSync,
  getAndroidAppInfo,
  getAndroidIncomingCallPermissionStatus,
  getAndroidBackgroundOperationStatus,
  isAndroidNative,
  markAndroidLastNotifiedMessage,
  openAndroidFullScreenIntentSettings,
  openAndroidNotificationSettings,
  openAndroidBackgroundOperationSettings,
  pickAndroidMedia,
  syncAndroidMediaWorkerConfig,
  type AndroidIncomingCallPermissionStatus,
  type AndroidUpdateInfo,
} from "../native/android";
import { formatMegabytes, useAndroidUpdateInstaller } from "../hooks/useAndroidUpdateInstaller";
import caduxLogo from "../../assets/cadux-logo.png";
import caduxScreenDesktop from "../../assets/cadux-screen-desktop.png";

function errorText(error: unknown, fallback: string): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  if (code.includes("permission-denied")) return "You are not authorised to perform this action.";
  if (code.includes("failed-precondition")) return "Cadux could not load this data because a required Firestore index is missing or still building. Contact support if the problem continues.";
  if (code.includes("network-request-failed") || code.includes("unavailable") || code.includes("deadline-exceeded")) return "A temporary server error occurred. Please try again.";
  if (code.includes("popup-closed-by-user")) return "The Google sign-in window was closed before sign-in finished.";
  // Service-layer errors are Error objects (or StartChatError with a
  // caduxCode); match on their message so users see the specific reason.
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message) {
    const lower = message.toLowerCase();
    if (lower.includes("username not found") || lower.includes("that user is not registered")) return "Username not found. That user is not registered with Cadux.";
    if (lower.includes("you cannot start a chat with yourself")) return "You cannot start a chat with yourself.";
    if (lower.includes("account is unavailable") || lower.includes("account unavailable")) return "This account is unavailable.";
    if (lower.includes("complete your onboarding")) return "Complete your onboarding first.";
    if (lower.includes("not authorised") || lower.includes("not authorized")) return "You are not authorised to perform this action.";
    if (lower.includes("temporary server error")) return "A temporary server error occurred. Please try again.";
    if (lower.includes("expiry-aware trusted message reader")) return "Disappearing-message history is unavailable until the secure message reader is deployed. Ask a conversation member to turn disappearing messages off after the applicable retention decision.";
    if (lower.includes("valid cadux username")) return message;
  }
  return fallback;
}

function startChatErrorText(error: unknown): string {
  const caduxCode = typeof error === "object" && error !== null && "caduxCode" in error ? String(error.caduxCode) : "";
  if (import.meta.env.DEV && !["invalid_username", "username_not_found", "self_chat", "account_unavailable"].includes(caduxCode)) {
    console.error("[cadux] start chat failed", error);
  }
  switch (caduxCode) {
    case "username_not_found": return "Username not found. That user is not registered with Cadux.";
    case "self_chat": return "You cannot start a chat with yourself.";
    case "account_unavailable": return "This account is unavailable.";
    case "onboarding_incomplete": return "Complete your onboarding first.";
    case "not_authorised": return "You are not authorised to perform this action.";
    case "server_error": return "A temporary server error occurred. Please try again.";
    case "invalid_username": return "Enter a valid Cadux username (3–20 characters, letters, numbers, _ or @, starting and ending with a letter or number).";
    default: return errorText(error, "A temporary server error occurred. Please try again.");
  }
}

function directUsernameStatusText(status: "idle" | "checking" | "found" | StartChatErrorCode): string {
  switch (status) {
    case "idle": return "Enter a username to check whether a conversation can be started.";
    case "checking": return "Checking username…";
    case "found": return "User found. You can start a conversation.";
    case "invalid_username": return "Invalid username.";
    case "username_not_found": return "Username not found.";
    case "self_chat": return "You cannot start a chat with yourself.";
    case "account_unavailable": return "This account is unavailable.";
    case "onboarding_incomplete": return "Complete your onboarding first.";
    case "not_authorised": return "You are not authorised to perform this action.";
    case "server_error": return "A temporary server error occurred. Please try again.";
  }
}

function AuthBrand() {
  return <Link className="auth-brand" to={isAndroidNative() ? ROUTES.app : ROUTES.home} aria-label={isAndroidNative() ? "Cadux app" : "Cadux home"}><img className="brand-logo-image" src={caduxLogo} alt="Cadux logo" /></Link>;
}

function GoogleMark() {
  return <svg className="google-mark" viewBox="0 0 48 48" aria-hidden="true"><path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.1h6.6c3.9-3.6 6.1-8.8 6.1-15Z"/><path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.6-5.1c-1.8 1.2-4.1 2-6.9 2-5.3 0-9.8-3.6-11.4-8.5H5.8v5.3A20 20 0 0 0 24 44Z"/><path fill="#FBBC05" d="M12.6 27.5a12 12 0 0 1 0-7v-5.3H5.8a20 20 0 0 0 0 17.6l6.8-5.3Z"/><path fill="#EA4335" d="M24 12c3 0 5.7 1 7.8 3.1l5.8-5.8C34.1 6.1 29.5 4 24 4A20 20 0 0 0 5.8 15.2l6.8 5.3C14.2 15.6 18.7 12 24 12Z"/></svg>;
}

function safeReturnPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^\/app\/(?:chat(?:\/[^/]+)?|settings|profile)$/.test(value) ? value : null;
}

export function LoginPage() {
  const { user, accountStatus, accountError, firebaseAvailable, signIn, signOut, refreshAccount } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const returnPath = safeReturnPath((location.state as { from?: unknown } | null)?.from);
  const accountDeleted = (location.state as { accountDeleted?: unknown } | null)?.accountDeleted === true;
  const switchAccountError = (location.state as { switchAccountError?: unknown } | null)?.switchAccountError === true;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(switchAccountError ? "Cadux could not switch accounts. Choose a Google account and try again." : "");

  useEffect(() => {
    if (!user || accountStatus === "loading") return;
    if (accountStatus === "active") navigate(returnPath ?? ROUTES.chat, { replace: true });
    else if (accountStatus === "needs-onboarding" || accountStatus === "needs-username") navigate(ROUTES.onboarding, { replace: true, state: { from: returnPath } });
    else if (accountStatus === "deletion-pending") navigate(ROUTES.chat, { replace: true });
  }, [user, accountStatus, navigate, returnPath]);

  if (accountStatus === "loading") return <CaduxLoader label="Checking your Cadux account" fullScreen />;

  async function handleSignIn() {
    setBusy(true);
    setError("");
    try {
      await signIn();
    } catch (caught) {
      setError(errorText(caught, "Google sign-in could not be completed. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  async function retryAccountCheck() {
    setError("");
    try {
      await refreshAccount();
    } catch {
      setError("The account check could not be retried. Reload Cadux or sign in again.");
    }
  }

  const showShowcase = !isAndroidNative();

  return (
    <main className="auth-page">
      <div className="auth-arch-backdrop" aria-hidden="true">
        <svg viewBox="0 0 1440 900" fill="none" preserveAspectRatio="xMidYMid slice">
          <path d="M260 900 A460 460 0 0 1 1180 900" stroke="currentColor" strokeOpacity="0.08" strokeWidth="1.2" />
          <path d="M400 900 A320 320 0 0 1 1040 900" stroke="#F2613F" strokeOpacity="0.16" strokeWidth="1.2" strokeDasharray="5 8" />
          <circle cx="468" cy="560" r="6" fill="#F2613F" fillOpacity="0.65" />
          <circle cx="964" cy="492" r="5" fill="currentColor" fillOpacity="0.35" />
        </svg>
      </div>

      <div className={`auth-shell${showShowcase ? " has-showcase" : ""}`}>
        {showShowcase && (
          <aside className="auth-showcase" aria-label="Cadux preview">
            <div className="auth-showcase-kicker">
              <span>CADUX</span>
              <i aria-hidden="true" />
              <span>WEB + ANDROID</span>
            </div>
            <h2 className="auth-showcase-title">
              Real conversations,<br /><em>without the noise.</em>
            </h2>
            <p className="auth-showcase-copy">
              Direct and group threads, WebRTC voice and video calls, Cadux Notes, and client-encrypted Google Drive text backups.
            </p>
            <div className="auth-device-frame">
              <div className="auth-device-bar" aria-hidden="true">
                <span /><span /><span />
              </div>
              <img
                src={caduxScreenDesktop}
                alt="Cadux messaging interface showing Messages sidebar, Design crew conversation, and Details panel"
              />
            </div>
            <div className="auth-showcase-meta">
              <span>@username identity</span>
              <span>Google Auth</span>
              <span>Firestore Rules protected</span>
            </div>
          </aside>
        )}

        <section className="auth-card" aria-labelledby="login-title">
          <div className="auth-card-accent" aria-hidden="true" />
          <div className="auth-card-top">
            <AuthBrand />
            <span className="auth-card-badge">MEMBER ACCESS</span>
          </div>
          <CaduxTestModeBanner />
          <p className="eyebrow">A quieter way to stay close</p>
          <h1 id="login-title">Welcome to <em>Cadux.</em></h1>
          <p className="auth-lede">Sign in with Google to continue. Cadux requires adult age self-declaration and Terms acceptance before opening messages.</p>
          {accountDeleted && <p className="success-message" role="status">Cadux confirmed that your account and personal profile were deleted. Historical conversations remain for their other members with your identity removed.</p>}
          <button className="google-sign-in" type="button" onClick={() => void handleSignIn()} disabled={!firebaseAvailable || busy}>
            <GoogleMark /><span>{busy ? "Opening Google sign-in…" : "Continue with Google"}</span>
          </button>
          {error && <p className="form-error" role="alert">{error}</p>}
          {accountStatus === "error" && <div className="setup-notice setup-notice--warning" role="alert"><strong>Account verification needs attention.</strong><span>{accountError}</span><div className="account-error-actions"><button className="btn btn--ghost" type="button" onClick={() => void retryAccountCheck()} disabled={!user}>Retry account check</button>{user && <button className="btn btn--ghost" type="button" onClick={() => void signOut()}>Sign out</button>}</div></div>}
          {!firebaseAvailable && <div className="setup-notice" role="status"><strong>Firebase setup is incomplete.</strong><span>Add the registered web app values listed in <code>.env.example</code> to your local `.env.local` file. Missing values: {firebaseConfigError?.replace("Missing Firebase web configuration: ", "") ?? "project configuration"}.</span></div>}
          <p className="auth-legal-note">By continuing, you can review the shared <Link to="/terms">Terms and Conditions</Link> and <Link to="/privacy-policy">Privacy Policy</Link>. The current legal text is a placeholder.</p>
          {returnPath && <p className="auth-return-note">After onboarding, Cadux will open the protected page you requested.</p>}
          <div className="auth-status-list"><span><Icon name="shield-check" /> 18+ self-declaration</span><span><Icon name="lock" /> Membership-protected chats</span></div>
          {!isAndroidNative() && <Link className="auth-back-link" to={ROUTES.home}>Back to Cadux home</Link>}
        </section>
      </div>
    </main>
  );
}

export function OnboardingPage({ usernameOnly = false }: { usernameOnly?: boolean }) {
  const { user, refreshAccount } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { theme } = useTheme();
  const returnPath = safeReturnPath((location.state as { from?: unknown } | null)?.from);
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [username, setUsername] = useState("");
  const [usernameStatus, setUsernameStatus] = useState<"idle" | "invalid" | "checking" | "available" | "taken" | "error">("idle");
  const [checkedUsername, setCheckedUsername] = useState("");
  const [usernameSuggestions, setUsernameSuggestions] = useState<string[]>([]);
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ageIsAdult = isAdultOn(dateOfBirth);
  const dateIsValid = isCalendarDate(dateOfBirth);
  const normalizedUsername = normalizeUsername(username);
  const usernameError = usernameValidationError(username);
  const usernameReady = usernameStatus === "available" && checkedUsername === normalizedUsername;
  const canContinue = usernameOnly
    ? Boolean(user && usernameReady && !busy)
    : Boolean(user && dateIsValid && ageIsAdult && ageConfirmed && termsAccepted && displayName.trim().length > 0 && displayName.trim().length <= 80 && usernameReady && !busy);

  useEffect(() => {
    setCheckedUsername("");
    setUsernameSuggestions([]);
    if (!username.trim()) {
      setUsernameStatus("idle");
      return;
    }
    if (usernameError) {
      setUsernameStatus("invalid");
      return;
    }
    let cancelled = false;
    setUsernameStatus("checking");
    const timer = window.setTimeout(() => {
      void checkUsernameAvailability(normalizedUsername).then((status) => {
        if (cancelled) return;
        setCheckedUsername(normalizedUsername);
        setUsernameStatus(status);
        if (status === "taken") setUsernameSuggestions(suggestUsernames(normalizedUsername));
      }).catch(() => {
        if (!cancelled) setUsernameStatus("error");
      });
    }, 280);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [normalizedUsername, username, usernameError]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!user || !canContinue) return;
    setBusy(true);
    if (usernameOnly) {
      try {
        await changeUsername(user.uid, normalizedUsername);
        const verifiedStatus = await refreshAccount();
        if (verifiedStatus !== "active") {
          setError("Cadux could not verify the new username yet. Your account remains protected; check the connection and retry.");
          return;
        }
        navigate(returnPath ?? ROUTES.chat, { replace: true });
      } catch (caught) {
        const code = typeof caught === "object" && caught !== null && "code" in caught ? String(caught.code) : "";
        setError(code.includes("permission-denied")
          ? "Cadux could not reserve this username. It may have just been claimed; choose another username and retry."
          : errorText(caught, "Cadux could not save this username. Check your connection and try again."));
      } finally {
        setBusy(false);
      }
      return;
    }
    const parsed = parseBirthDate(dateOfBirth);
    if (!parsed) { setBusy(false); return setError("Enter a valid date of birth."); }
    try {
      await completeOnboarding({ user, displayName, username: normalizedUsername, dateOfBirth: parsed, theme });
      const verifiedStatus = await refreshAccount();
      if (verifiedStatus !== "active") {
        setError(verifiedStatus === "error"
          ? "Onboarding was saved, but Cadux could not verify the records with Firestore. Review the rules and retry."
          : "Cadux has not confirmed all onboarding requirements yet. Review the information and retry.");
        return;
      }
      navigate(returnPath ?? ROUTES.chat, { replace: true });
    } catch (caught) {
        const code = typeof caught === "object" && caught !== null && "code" in caught ? String(caught.code) : "";
        setError(code.includes("permission-denied")
          ? "Cadux could not reserve this username and complete onboarding. It may have just been claimed; choose another username and retry."
          : errorText(caught, "Cadux could not complete onboarding. Check your connection and try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page onboarding-page">
      <section className="onboarding-card" aria-labelledby="onboarding-title">
        <div className="auth-card-top"><AuthBrand /></div>
        <CaduxTestModeBanner />
        <p className="eyebrow">One more step</p>
        <h1 id="onboarding-title">{usernameOnly ? <>Choose your <em>username.</em></> : <>Set up your <em>account.</em></>}</h1>
        <p className="auth-lede">{usernameOnly ? "Your age check and Terms acceptance are already saved. Choose a unique username before opening Cadux." : "Cadux is for adults aged 18 and above. Your date of birth is checked against the eligibility threshold, but Cadux does not independently verify identity or age."}</p>

        <form className="onboarding-form" onSubmit={(event) => void handleSubmit(event)}>
          {!usernameOnly && <><label className="field-label" htmlFor="display-name">Display name</label>
          <input id="display-name" className="text-input" autoComplete="name" maxLength={80} value={displayName} onChange={(event) => setDisplayName(event.target.value)} required /></>}

          <label className="field-label" htmlFor="username">Your username</label>
          <input id="username" className="text-input" autoComplete="username" autoCapitalize="none" spellCheck={false} minLength={3} maxLength={20} value={username} onChange={(event) => { setUsername(event.target.value); setError(""); }} aria-describedby="username-guidance username-result" required />
          <p id="username-guidance" className="small-note">Choose a public username, 3–20 characters. Letters, numbers, _ and @ are supported. It is case-insensitive and will not use your email address.</p>
          <div id="username-result" className={`username-result${usernameStatus === "invalid" || usernameStatus === "taken" || usernameStatus === "error" ? " is-error" : ""}`} aria-live="polite">
            {usernameStatus === "idle" && "Your username will be visible to other Cadux users."}
            {usernameStatus === "invalid" && (usernameError ?? "Invalid username.")}
            {usernameStatus === "checking" && "Checking availability…"}
            {usernameStatus === "available" && checkedUsername === normalizedUsername && "Username available."}
            {usernameStatus === "taken" && "Username already taken. Choose a suggestion or edit your username."}
            {usernameStatus === "error" && "Could not check username availability. Check your connection and try again."}
          </div>
          {usernameSuggestions.length > 0 && <div className="username-suggestions" aria-label="Suggested usernames">{usernameSuggestions.map((suggestion) => <button key={suggestion} className="username-suggestion" type="button" onClick={() => { setUsername(suggestion); setError(""); }}>{suggestion}</button>)}</div>}

          {!usernameOnly && <><label className="field-label" htmlFor="date-of-birth">Date of birth</label>
          <input id="date-of-birth" className="text-input" type="date" max={new Date().toISOString().slice(0, 10)} value={dateOfBirth} onChange={(event) => { setDateOfBirth(event.target.value); setError(""); }} required aria-describedby="age-result" />
          <div id="age-result" className={dateOfBirth && (!dateIsValid || !ageIsAdult) ? "eligibility-message is-error" : "eligibility-message"} aria-live="polite">
            {dateOfBirth && (!dateIsValid || !ageIsAdult) ? "Cadux is only available to people aged 18 and above. You cannot continue with this date." : dateOfBirth && ageIsAdult ? `You meet the 18+ date threshold. (Based on the date you entered.)` : "Enter your date of birth to check the 18+ requirement."}
          </div>

          <label className="consent-check"><input type="checkbox" checked={ageConfirmed} onChange={(event) => setAgeConfirmed(event.target.checked)} required /><span>I confirm that I am at least 18 years old.</span></label>
          <label className="consent-check"><input type="checkbox" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} required /><span>I have read and agree to the Cadux <Link to="/terms" target="_blank" rel="noopener">Terms &amp; Conditions</Link>.</span></label></>}

          {!usernameOnly && <div className="setup-notice setup-notice--warning"><strong>Terms placeholder</strong><span>The Terms page is placeholder content supplied for development. Replace it with approved text and update its version and hash before public launch.</span><span>Current version: {TERMS_POLICY_VERSION} · SHA-256: {TERMS_POLICY_HASH.slice(0, 12)}…</span></div>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn btn--primary onboarding-continue" type="submit" disabled={!canContinue}>{busy ? "Saving your choices…" : usernameOnly ? "Save username" : "Continue to Cadux"}</button>
        </form>
        {!isAndroidNative() && <Link className="auth-back-link" to={ROUTES.home}>Back to Cadux home</Link>}
      </section>
    </main>
  );
}

interface ConversationItem extends Conversation {
  id: string;
}

function conversationTitle(conversation: ConversationItem, userId: string, profileNames: Record<string, string>, nicknames: Record<string, string> = {}): string {
  if (conversation.kind === "group") return conversation.title;
  const peer = conversation.memberIds.find((member) => member !== userId)
    ?? "";
  if (!peer && (conversation.deletedParticipantCount ?? 0) > 0) return "Deleted Account";
  return nicknames[peer] || profileNames[peer] || "Direct conversation";
}

function conversationAvatar(conversation: ConversationItem, userId: string, profileAvatars: Record<string, string>): string {
  if (conversation.kind === "group") return conversation.title.slice(0, 2).toUpperCase();
  const peer = conversation.memberIds.find((member) => member !== userId)
    ?? "";
  if (!peer && (conversation.deletedParticipantCount ?? 0) > 0) return "⚪";
  return profileAvatars[peer] ?? "🙂";
}

function conversationAvatarProfile(conversation: ConversationItem, userId: string, profiles: Record<string, UserProfile>): UserProfile | null {
  if (conversation.kind === "group") return null;
  const peer = conversation.memberIds.find((member) => member !== userId) ?? "";
  if (!peer) return null;
  return profiles[peer] ?? null;
}

function formatClock(timestamp: { toDate: () => Date } | null | undefined): string {
  return timestamp ? timestamp.toDate().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
}

function formatDayLabel(timestamp: { toDate: () => Date } | null | undefined): { key: string; label: string } {
  if (!timestamp) return { key: "today", label: "Today" };
  const date = timestamp.toDate();
  const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const yesterdayKey = `${yesterday.getFullYear()}-${yesterday.getMonth()}-${yesterday.getDate()}`;
  if (key === todayKey) return { key, label: "Today" };
  if (key === yesterdayKey) return { key, label: "Yesterday" };
  return {
    key,
    label: date.toLocaleDateString([], {
      month: "short",
      day: "numeric",
      year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
    }),
  };
}

const SWIPE_REPLY_THRESHOLD = 52;
const SWIPE_REPLY_MAX_OFFSET = 72;

function cancelMessageListAutoScroll(frame: { current: number | null }) {
  if (frame.current !== null) cancelAnimationFrame(frame.current);
  frame.current = null;
}

function scrollMessageListToLatest(list: HTMLElement, frame: { current: number | null }) {
  cancelMessageListAutoScroll(frame);
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const start = list.scrollTop;
  const target = Math.max(0, list.scrollHeight - list.clientHeight);
  if (reduceMotion || Math.abs(target - start) < 2) {
    list.scrollTop = target;
    return;
  }

  const duration = 220;
  let startedAt: number | null = null;
  const step = (now: number) => {
    if (!list.isConnected) {
      frame.current = null;
      return;
    }
    startedAt ??= now;
    const progress = Math.min(1, (now - startedAt) / duration);
    const eased = 1 - (1 - progress) ** 3;
    const currentTarget = Math.max(0, list.scrollHeight - list.clientHeight);
    list.scrollTop = start + (currentTarget - start) * eased;
    if (progress < 1) frame.current = requestAnimationFrame(step);
    else {
      list.scrollTop = currentTarget;
      frame.current = null;
    }
  };
  frame.current = requestAnimationFrame(step);
}

function NewConversationForms({ userId, onCreated }: { userId: string; onCreated: (id: string) => void }) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const [directId, setDirectId] = useState("");
  const [directUsernameStatus, setDirectUsernameStatus] = useState<"idle" | "checking" | "found" | StartChatErrorCode>("idle");
  const [groupName, setGroupName] = useState("");
  const [groupIds, setGroupIds] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const busyRef = useRef(false);

  function finishClose() {
    if (detailsRef.current) detailsRef.current.open = false;
    setClosing(false);
    summaryRef.current?.focus();
  }

  function requestClose() {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finishClose();
      return;
    }
    setClosing(true);
  }

  useEffect(() => {
    if (!directId.trim()) {
      setDirectUsernameStatus("idle");
      return;
    }
    const normalized = normalizeUsername(directId).replace(/^@/, "");
    if (usernameValidationError(normalized)) {
      setDirectUsernameStatus("invalid_username");
      return;
    }
    let cancelled = false;
    setDirectUsernameStatus("checking");
    const timer = window.setTimeout(() => {
      void checkDirectUsername(userId, normalized).then((status) => {
        if (!cancelled) setDirectUsernameStatus(status);
      }).catch((caught) => {
        if (cancelled) return;
        const code = typeof caught === "object" && caught !== null && "code" in caught ? String(caught.code) : "";
        setDirectUsernameStatus(code.includes("permission-denied") ? "not_authorised" : "server_error");
      });
    }, 300);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [directId, userId]);

  async function createDirect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setError("");
    try {
      const createdId = await createDirectConversation(userId, directId);
      setDirectId("");
      if (detailsRef.current) detailsRef.current.open = false;
      setClosing(false);
      onCreated(createdId);
    } catch (caught) { setError(startChatErrorText(caught)); }
    finally { busyRef.current = false; setBusy(false); }
  }

  async function createGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setError("");
    try {
      const ids = groupIds.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
      const createdId = await createGroupConversation(userId, groupName, ids);
      setGroupName(""); setGroupIds("");
      if (detailsRef.current) detailsRef.current.open = false;
      setClosing(false);
      onCreated(createdId);
    } catch (caught) { setError(errorText(caught, "Cadux could not create this group.")); }
    finally { busyRef.current = false; setBusy(false); }
  }

  return (
    <details ref={detailsRef} className="conversation-create" onToggle={(event) => { if (event.currentTarget.open) setClosing(false); }}>
      <summary ref={summaryRef} aria-label="New conversation" data-tooltip="New conversation" title="New conversation"><Icon name="plus" /><span className="sr-only">New conversation</span></summary>
      <div className={`conversation-create-panel${closing ? " is-closing" : ""}`} onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && closing) finishClose();
      }}>
        <div className="conversation-create-panel-head">
          <span>New conversation</span>
          <button className="conversation-create-close" type="button" onClick={requestClose} aria-label="Close new conversation" title="Close new conversation" disabled={closing}><Icon name="minus" /></button>
        </div>
        <form onSubmit={(event) => void createDirect(event)}>
          <label className="field-label" htmlFor="new-direct-id">Start one-to-one</label>
          <input id="new-direct-id" className="text-input" value={directId} onChange={(event) => { setDirectId(event.target.value); setError(""); }} placeholder="Other person's username" autoComplete="off" required aria-describedby="direct-username-status" />
          <p id="direct-username-status" data-testid="direct-username-status" className={`username-result${["invalid_username", "username_not_found", "self_chat", "account_unavailable", "onboarding_incomplete", "not_authorised", "server_error"].includes(directUsernameStatus) ? " is-error" : ""}`} aria-live="polite">{directUsernameStatusText(directUsernameStatus)}</p>
          <button className="btn btn--primary btn--sm" type="submit" disabled={busy}>{busy ? "Starting…" : "Start chat"}</button>
        </form>
        <form onSubmit={(event) => void createGroup(event)}>
          <label className="field-label" htmlFor="new-group-name">Create a group</label>
          <input id="new-group-name" className="text-input" value={groupName} onChange={(event) => setGroupName(event.target.value)} placeholder="Group name" maxLength={80} required />
          <label className="field-label" htmlFor="new-group-members">Member usernames</label>
          <textarea id="new-group-members" className="text-input" value={groupIds} onChange={(event) => setGroupIds(event.target.value)} placeholder="Enter usernames separated by commas" rows={2} required />
          <button className="btn btn--ghost btn--sm" type="submit" disabled={busy}>{busy ? "Creating…" : "Create group"}</button>
        </form>
        {error && <p className="form-error" role="alert">{error}</p>}
        <p className="small-note">Enter the username a person shared with you. Cadux looks up one username at a time and never shows email addresses.</p>
      </div>
    </details>
  );
}

function ConversationSidebar({ conversations, profiles, profileNames, profileAvatars, memberStates, notePeers, notesByUser, notesError, onSaveNote, onDeleteNote, onLockChat, onDeleteChat, onUnlockChat, onRemoveLock, profileAvatar, userId, selectedId, onCreated, collapsed, onToggle }: {
  conversations: ConversationItem[];
  profiles: Record<string, UserProfile>;
  profileNames: Record<string, string>;
  profileAvatars: Record<string, string>;
  memberStates: Record<string, ConversationViewState>;
  notePeers: ConnectedNotePeer[];
  notesByUser: Record<string, UserNote>;
  notesError: string;
  onSaveNote: (text: string, color: NoteColorId) => Promise<void>;
  onDeleteNote: () => Promise<void>;
  onLockChat: (conversationId: string) => Promise<void>;
  onDeleteChat: (conversationId: string) => Promise<void>;
  onUnlockChat: (conversationId: string) => Promise<void>;
  onRemoveLock: (conversationId: string) => Promise<void>;
  profileAvatar: string;
  userId: string;
  selectedId?: string;
  onCreated: (id: string) => void;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { railSection, setRailSection, showStoryComingSoon, isCompactViewport, avatar: shellAvatar, profile: shellProfile } = useAppShell();
  const prefersReducedMotion = useMediaMatches("(prefers-reduced-motion: reduce)");
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const messagesPaneRef = useRef<HTMLDivElement | null>(null);
  const collapsibleHeaderRef = useRef<HTMLDivElement | null>(null);
  const swipeViewportRef = useRef<HTMLDivElement | null>(null);
  const swipeTrackRef = useRef<HTMLDivElement | null>(null);
  const [headerCollapsedInert, setHeaderCollapsedInert] = useState(false);
  const collapsibleHeightRef = useRef(168);
  const headerCollapseRafRef = useRef<number | null>(null);
  const pendingCollapseScrollTopRef = useRef(0);
  const swipeRafRef = useRef<number | null>(null);
  const pendingSwipeOffsetRef = useRef(0);
  const [isSwipingSections, setIsSwipingSections] = useState(false);
  const swipeSessionRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTimeMs: number;
    lastX: number;
    lastTimeMs: number;
    velocityPxPerMs: number;
    axis: SwipeAxisLock;
    currentIndex: number;
    dragOffsetPx: number;
  } | null>(null);
  const suppressSwipeClickRef = useRef(false);
  const [actionMenu, setActionMenu] = useState<{ conversationId: string; left: number; top: number } | null>(null);
  const [actionError, setActionError] = useState("");
  const longPressTimer = useRef<number | null>(null);
  const longPressStart = useRef<{ conversationId: string; x: number; y: number } | null>(null);
  const suppressNavigation = useRef<string | null>(null);
  const filtered = useMemo(() => conversations.filter((conversation) => {
    const state = memberStates[conversation.id];
    return state?.deletedAt == null
      && !state?.locked
      && conversationTitle(conversation, userId, profileNames, state?.nicknames).toLowerCase().includes(search.toLowerCase());
  }), [conversations, memberStates, profileNames, search, userId]);
  const lockedConversations = useMemo(
    () => conversations.filter((conversation) => memberStates[conversation.id]?.loaded
      && memberStates[conversation.id]?.locked
      && memberStates[conversation.id]?.deletedAt == null),
    [conversations, memberStates],
  );
  const contacts = useMemo(() => {
    const entries = new Map<string, { peerId: string; conversationId: string; name: string; avatar: string; profile: UserProfile | null }>();
    for (const conversation of conversations) {
      if (conversation.kind !== "direct") continue;
      if (memberStates[conversation.id]?.locked) continue;
      const peerId = conversation.memberIds.find((id) => id !== userId);
      if (!peerId || entries.has(peerId)) continue;
      entries.set(peerId, {
        peerId,
        conversationId: conversation.id,
        name: memberStates[conversation.id]?.nicknames[peerId] || profileNames[peerId] || "Cadux member",
        avatar: profileAvatars[peerId] ?? "🙂",
        profile: profiles[peerId] ?? null,
      });
    }
    return Array.from(entries.values());
  }, [conversations, memberStates, profileAvatars, profileNames, profiles, userId]);

  useEffect(() => () => {
    if (longPressTimer.current !== null) window.clearTimeout(longPressTimer.current);
    if (headerCollapseRafRef.current !== null) window.cancelAnimationFrame(headerCollapseRafRef.current);
    if (swipeRafRef.current !== null) window.cancelAnimationFrame(swipeRafRef.current);
  }, []);

  useEffect(() => {
    if (prefersReducedMotion) {
      sidebarRef.current?.style.setProperty("--collapse-p", "0");
      setHeaderCollapsedInert(false);
    }
  }, [prefersReducedMotion]);

  useEffect(() => {
    const headerEl = collapsibleHeaderRef.current;
    const paneEl = messagesPaneRef.current;
    if (!headerEl || !paneEl) return;
    const syncSpace = () => {
      const measured = Math.ceil(headerEl.getBoundingClientRect().height);
      if (measured > 40) {
        const total = measured + 4;
        collapsibleHeightRef.current = total;
        paneEl.style.setProperty("--collapsible-h", `${total}px`);
      }
    };
    syncSpace();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncSpace);
    observer.observe(headerEl);
    return () => observer.disconnect();
  }, [notePeers.length, search, notesError]);

  const activeSectionIndex = Math.max(
    0,
    SIDEBAR_SECTION_ORDER.indexOf(railSection),
  );

  useEffect(() => {
    if (!isSwipingSections && swipeTrackRef.current) {
      swipeTrackRef.current.style.setProperty("--swipe-drag-x", "0px");
    }
  }, [railSection, isSwipingSections]);

  function handleMessagesScroll(scrollTop: number) {
    pendingCollapseScrollTopRef.current = scrollTop;
    if (headerCollapseRafRef.current !== null) return;
    headerCollapseRafRef.current = window.requestAnimationFrame(() => {
      headerCollapseRafRef.current = null;
      const progress = computeHeaderCollapseProgress(
        pendingCollapseScrollTopRef.current,
        collapsibleHeightRef.current,
        prefersReducedMotion,
      );
      sidebarRef.current?.style.setProperty("--collapse-p", String(progress));
      const nextInert = progress >= 0.85;
      setHeaderCollapsedInert((prev) => (prev === nextInert ? prev : nextInert));
    });
  }

  function handleSidebarPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse") return;
    if (isSwipeOriginExcluded(event.target)) return;
    cancelLongPress();
    const now = performance.now();
    swipeSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTimeMs: now,
      lastX: event.clientX,
      lastTimeMs: now,
      velocityPxPerMs: 0,
      axis: "pending",
      currentIndex: activeSectionIndex,
      dragOffsetPx: 0,
    };
  }

  function handleSidebarPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const session = swipeSessionRef.current;
    if (!session || event.pointerId !== session.pointerId) return;
    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    if (session.axis === "pending") {
      const nextAxis = resolveTouchAxisLock(dx, dy, 10);
      if (nextAxis === "vertical") {
        swipeSessionRef.current = null;
        return;
      }
      if (nextAxis === "horizontal") {
        session.axis = "horizontal";
        suppressSwipeClickRef.current = true;
        cancelLongPress();
        setIsSwipingSections(true);
      } else {
        return;
      }
    }
    const now = performance.now();
    const dt = Math.max(1, now - session.lastTimeMs);
    const instantVelocity = (event.clientX - session.lastX) / dt;
    session.velocityPxPerMs = session.velocityPxPerMs * 0.45 + instantVelocity * 0.55;
    session.lastX = event.clientX;
    session.lastTimeMs = now;
    const resisted = applySwipeEdgeResistance(dx, session.currentIndex, SIDEBAR_SECTION_ORDER.length);
    session.dragOffsetPx = resisted;
    pendingSwipeOffsetRef.current = resisted;
    if (swipeRafRef.current === null) {
      swipeRafRef.current = window.requestAnimationFrame(() => {
        swipeRafRef.current = null;
        swipeTrackRef.current?.style.setProperty(
          "--swipe-drag-x",
          `${pendingSwipeOffsetRef.current.toFixed(1)}px`,
        );
      });
    }
  }

  function finishSidebarSwipe(event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) {
    const session = swipeSessionRef.current;
    if (!session || event.pointerId !== session.pointerId) return;
    swipeSessionRef.current = null;
    if (swipeRafRef.current !== null) {
      window.cancelAnimationFrame(swipeRafRef.current);
      swipeRafRef.current = null;
    }
    if (session.axis !== "horizontal") return;

    const rawDelta = cancelled ? 0 : event.clientX - session.startX;
    const viewportWidth = swipeViewportRef.current?.clientWidth || 320;
    const nextIndex = cancelled
      ? session.currentIndex
      : resolveSwipeSectionIndex({
          currentIndex: session.currentIndex,
          sectionCount: SIDEBAR_SECTION_ORDER.length,
          deltaX: rawDelta,
          velocityPxPerMs: session.velocityPxPerMs,
          containerWidth: viewportWidth,
        });
    const nextSection = SIDEBAR_SECTION_ORDER[nextIndex] ?? "messages";
    if (swipeTrackRef.current) {
      swipeTrackRef.current.style.setProperty("--swipe-drag-x", "0px");
    }
    setIsSwipingSections(false);
    if (nextSection !== railSection) {
      setRailSection(nextSection);
      if (nextSection === "story") {
        showStoryComingSoon();
      }
    }
    window.setTimeout(() => {
      suppressSwipeClickRef.current = false;
    }, 80);
  }

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        setRailSection("messages");
        if (collapsed) onToggle();
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [collapsed, onToggle, setRailSection]);

  useEffect(() => {
    if (!actionMenu) return;
    const closeMenu = (event: Event) => {
      if (event.type === "keydown" && (event as KeyboardEvent).key === "Escape") {
        setActionMenu(null);
        suppressNavigation.current = null;
      }
      if (event.type === "pointerdown"
        && !(event.target instanceof Element && event.target.closest(".conversation-context-menu"))) {
        setActionMenu(null);
        suppressNavigation.current = null;
      }
    };
    document.addEventListener("keydown", closeMenu);
    document.addEventListener("pointerdown", closeMenu);
    return () => {
      document.removeEventListener("keydown", closeMenu);
      document.removeEventListener("pointerdown", closeMenu);
    };
  }, [actionMenu]);

  function openConversationActions(conversationId: string, clientX: number, clientY: number) {
    setActionError("");
    setActionMenu({
      conversationId,
      left: Math.max(8, Math.min(clientX, window.innerWidth - 224)),
      top: Math.max(8, Math.min(clientY, window.innerHeight - 132)),
    });
  }

  function cancelLongPress() {
    if (longPressTimer.current !== null) window.clearTimeout(longPressTimer.current);
    longPressTimer.current = null;
    longPressStart.current = null;
  }

  async function performConversationAction(action: "lock" | "unlock" | "remove-lock" | "delete") {
    if (!actionMenu) return;
    const { conversationId: id } = actionMenu;
    setActionMenu(null);
    suppressNavigation.current = null;
    try {
      if (action === "delete") {
        const conversation = conversations.find((item) => item.id === id);
        if (!conversation) return;
        const title = conversationTitle(conversation, userId, profileNames, memberStates[id]?.nicknames);
        if (!window.confirm(`Delete "${title}" from your account? The other participant's messages and chat will remain unchanged.`)) return;
        await onDeleteChat(id);
      } else if (action === "lock") {
        await onLockChat(id);
      } else if (action === "remove-lock") {
        await onRemoveLock(id);
      } else {
        await onUnlockChat(id);
      }
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "The chat action could not be completed.");
    }
  }

  const resolvedAvatar = profileAvatar || shellAvatar;
  const currentUserProfile = profiles[userId] ?? shellProfile;
  const headingLabel = railSection === "calls"
    ? "Calls"
    : railSection === "contacts"
      ? "Contacts"
      : railSection === "story"
        ? "Story"
        : "Messages";

  return (
    <aside
      ref={sidebarRef}
      className={`conversation-sidebar${selectedId ? " has-selection" : ""}${railSection === "messages" ? " is-messages-section" : ""}${headerCollapsedInert ? " is-header-condensed" : ""}`}
      aria-label="Conversations"
      inert={collapsed}
    >
      <div className="conversation-sidebar-head">
        <h1>{headingLabel}</h1>
        <div className="conversation-sidebar-actions">
          {isCompactViewport && <AccountMenuSlot />}
          <button className="icon-button conversation-sidebar-toggle" type="button" onClick={onToggle} aria-label="Hide conversations" title="Hide conversations"><Icon name="arrow-left" /></button>
          <NewConversationForms userId={userId} onCreated={(id) => { setRailSection("messages"); onCreated(id); }} />
        </div>
      </div>

      <div
        ref={swipeViewportRef}
        className="sidebar-swipe-viewport"
        onPointerDown={handleSidebarPointerDown}
        onPointerMove={handleSidebarPointerMove}
        onPointerUp={(event) => finishSidebarSwipe(event, false)}
        onPointerCancel={(event) => finishSidebarSwipe(event, true)}
        onClickCapture={(event) => {
          if (suppressSwipeClickRef.current) {
            event.preventDefault();
            event.stopPropagation();
            suppressSwipeClickRef.current = false;
          }
        }}
      >
        <div
          ref={swipeTrackRef}
          className={`sidebar-swipe-track${isSwipingSections ? " is-swiping" : ""}`}
          style={{ "--swipe-index": activeSectionIndex } as CSSProperties}
        >
          <div
            ref={messagesPaneRef}
            className="sidebar-swipe-pane conversation-messages-pane"
            aria-hidden={railSection !== "messages"}
            inert={railSection !== "messages"}
          >
            <div
              ref={collapsibleHeaderRef}
              className="conversation-messages-collapsible"
              inert={headerCollapsedInert}
              aria-hidden={headerCollapsedInert}
            >
              <label className="conversation-search">
                <Icon name="search" />
                <span className="sr-only">Search conversations</span>
                <input ref={searchInputRef} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search conversations" />
                {search ? (
                  <button
                    type="button"
                    className="conversation-search-clear"
                    onClick={() => {
                      setSearch("");
                      searchInputRef.current?.focus();
                    }}
                    aria-label="Clear conversation search"
                  >
                    <Icon name="close" />
                  </button>
                ) : (
                  !isCompactViewport && <kbd className="conversation-search-kbd" aria-hidden="true">⌘K</kbd>
                )}
              </label>
              <CaduxNotesSection
                currentUserId={userId}
                currentUserAvatar={resolvedAvatar}
                currentUserProfile={currentUserProfile}
                peers={notePeers}
                notesByUser={notesByUser}
                notesError={notesError}
                onSaveNote={onSaveNote}
                onDeleteNote={onDeleteNote}
                onOpenConversation={(id) => { setRailSection("messages"); onCreated(id); }}
              />
            </div>
            <div
              className="conversation-list conversation-list--messages"
              role="list"
              aria-label="Your conversations"
              onScroll={(event) => handleMessagesScroll(event.currentTarget.scrollTop)}
            >
              {filtered.map((conversation) => {
                const title = conversationTitle(conversation, userId, profileNames, memberStates[conversation.id]?.nicknames);
                const active = selectedId === conversation.id;
                const state = memberStates[conversation.id];
                const unread = Boolean(conversation.lastMessageId
                  && conversation.lastMessageSenderId !== userId
                  && state?.lastReadMessageId !== conversation.lastMessageId);
                const preview = !state?.loaded
                  ? "Loading chat details…"
                  : conversation.lastMessageId && state.hiddenMessageIds.includes(conversation.lastMessageId)
                  ? "Message removed"
                  : conversation.lastMessageText || (conversation.kind === "group" ? `${conversation.memberIds.length} members` : "Start the conversation");
                const fallbackAvatar = conversationAvatar(conversation, userId, profileAvatars);
                const peerProfile = conversationAvatarProfile(conversation, userId, profiles);
                return (
                  <Link
                    className={`conversation-item${active ? " is-active" : ""}${unread ? " has-unread" : ""}`}
                    key={conversation.id}
                    to={`${ROUTES.chat}/${conversation.id}`}
                    onPointerDown={(event) => {
                      if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
                      cancelLongPress();
                      longPressStart.current = { conversationId: conversation.id, x: event.clientX, y: event.clientY };
                      longPressTimer.current = window.setTimeout(() => {
                        suppressNavigation.current = conversation.id;
                        openConversationActions(conversation.id, event.clientX, event.clientY);
                        longPressTimer.current = null;
                      }, 600);
                    }}
                    onPointerMove={(event) => {
                      const start = longPressStart.current;
                      if (start && start.conversationId === conversation.id
                        && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancelLongPress();
                    }}
                    onPointerUp={cancelLongPress}
                    onPointerCancel={cancelLongPress}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      suppressNavigation.current = conversation.id;
                      openConversationActions(conversation.id, event.clientX, event.clientY);
                    }}
                    onClick={(event) => {
                      if (suppressNavigation.current === conversation.id) {
                        event.preventDefault();
                        event.stopPropagation();
                        suppressNavigation.current = null;
                        return;
                      }
                      try { navigator.vibrate?.(6); } catch { /* Haptics are optional. */ }
                    }}
                    aria-current={active ? "page" : undefined}
                    role="listitem"
                  >
                    <AvatarBadge
                      className={`conversation-avatar${conversation.kind === "group" ? " is-group" : ""}`}
                      profile={peerProfile}
                      emoji={fallbackAvatar}
                      groupLabel={conversation.kind === "group" ? fallbackAvatar : undefined}
                    />
                    <span className="conversation-item-copy">
                      <span className="conversation-item-row"><strong>{title}</strong><span className="conversation-item-time">{formatClock(conversation.lastMessageAt)}</span></span>
                      <span className="conversation-item-row"><span className="conversation-item-preview">{preview}</span>{unread && <span className="conversation-unread-dot" role="img" aria-label="Unread messages" />}</span>
                    </span>
                  </Link>
                );
              })}
              {!filtered.length && <p className="conversation-empty">{search ? "No conversations match that search." : "Your conversations will appear here."}</p>}
              {actionError && <p className="inline-error" role="alert">{actionError}</p>}
              {lockedConversations.length > 0 && (
                <section className="locked-chats" aria-label="Locked Chats">
                  <h2>Locked Chats</h2>
                  <div className="conversation-list conversation-list--locked" role="list" aria-label="Locked conversations">
                    {lockedConversations.map((conversation) => {
                      const title = conversationTitle(conversation, userId, profileNames, memberStates[conversation.id]?.nicknames);
                      const fallbackAvatar = conversationAvatar(conversation, userId, profileAvatars);
                      return (
                        <button
                          key={conversation.id}
                          className="conversation-item locked-chat-item"
                          type="button"
                          role="listitem"
                          onPointerDown={(event) => {
                            if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
                            cancelLongPress();
                            longPressStart.current = { conversationId: conversation.id, x: event.clientX, y: event.clientY };
                            longPressTimer.current = window.setTimeout(() => {
                              suppressNavigation.current = conversation.id;
                              openConversationActions(conversation.id, event.clientX, event.clientY);
                              longPressTimer.current = null;
                            }, 600);
                          }}
                          onPointerMove={(event) => {
                            const start = longPressStart.current;
                            if (start && start.conversationId === conversation.id
                              && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancelLongPress();
                          }}
                          onPointerUp={cancelLongPress}
                          onPointerCancel={cancelLongPress}
                          onClick={(event) => {
                            if (suppressNavigation.current === conversation.id) {
                              event.preventDefault();
                              suppressNavigation.current = null;
                              return;
                            }
                            void onUnlockChat(conversation.id).catch((caught) => setActionError(caught instanceof Error ? caught.message : "Authentication failed."));
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault();
                            openConversationActions(conversation.id, event.clientX, event.clientY);
                          }}
                        >
                          <AvatarBadge className="conversation-avatar" emoji={fallbackAvatar} />
                          <span className="conversation-item-copy">
                            <span className="conversation-item-row"><strong>{title}</strong></span>
                            <span className="conversation-item-preview">Locked · authenticate to open</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
            {actionMenu && (
              <div className="conversation-context-menu" role="menu" aria-label="Chat actions" style={{ left: actionMenu.left, top: actionMenu.top }}>
                {memberStates[actionMenu.conversationId]?.locked
                  ? <>
                    <button type="button" role="menuitem" onClick={() => void performConversationAction("unlock")}>Unlock Chat</button>
                    <button type="button" role="menuitem" onClick={() => void performConversationAction("remove-lock")}>Remove Lock</button>
                  </>
                  : <button type="button" role="menuitem" onClick={() => void performConversationAction("lock")}>Lock Chat</button>}
                <button type="button" role="menuitem" className="is-danger" onClick={() => void performConversationAction("delete")}>Delete Chat</button>
              </div>
            )}
          </div>

          <div
            className="sidebar-swipe-pane"
            aria-hidden={railSection !== "calls"}
            inert={railSection !== "calls"}
          >
            <CallHistoryPanel
              currentUserId={userId}
              profiles={profiles}
              profileNames={profileNames}
              onOpenConversation={(id) => { setRailSection("messages"); onCreated(id); }}
              onBackToMessages={() => setRailSection("messages")}
            />
          </div>

          <div
            className="sidebar-swipe-pane"
            aria-hidden={railSection !== "contacts"}
            inert={railSection !== "contacts"}
          >
            <div className="rail-section-panel rail-section-panel--list">
              <p className="small-note">Direct conversation contacts appear below. Use the + button above to find someone by username.</p>
              <div className="conversation-list" role="list" aria-label="Contacts">
                {contacts.map((contact) => (
                  <Link key={contact.peerId} className="conversation-item" to={`${ROUTES.chat}/${contact.conversationId}`} onClick={() => setRailSection("messages")} role="listitem">
                    <AvatarBadge className="conversation-avatar" profile={contact.profile} emoji={contact.avatar} />
                    <span className="conversation-item-copy">
                      <span className="conversation-item-row"><strong>{contact.name}</strong></span>
                      <span className="conversation-item-row"><span className="conversation-item-preview">Open direct conversation</span></span>
                    </span>
                  </Link>
                ))}
                {!contacts.length && <p className="conversation-empty">No direct contacts yet. Use + to start a conversation by username.</p>}
              </div>
              <div className="rail-section-footer-actions">
                <Link className="btn btn--ghost btn--sm" to={ROUTES.profile}>Your profile</Link>
                <button className="btn btn--primary btn--sm" type="button" onClick={() => setRailSection("messages")}>Messages</button>
              </div>
            </div>
          </div>

          <div
            className="sidebar-swipe-pane"
            aria-hidden={railSection !== "story"}
            inert={railSection !== "story"}
          >
            <div className="rail-section-panel rail-section-story">
              <span className="rail-section-icon"><Icon name="story" /></span>
              <h2>Stories</h2>
              <p>Stories are coming in a future update. Ephemeral updates and media moments will live here cleanly without cluttering your chats.</p>
              <div className="rail-section-footer-actions">
                <button className="btn btn--primary btn--sm" type="button" onClick={() => setRailSection("messages")}>Back to Messages</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {isCompactViewport && (
        <nav className="sidebar-footer-nav" aria-label="Workspace navigation">
          <button
            type="button"
            className={`sidebar-footer-btn${railSection === "messages" ? " is-active" : ""}`}
            onClick={() => setRailSection("messages")}
            aria-label="Messages"
            aria-current={railSection === "messages" ? "page" : undefined}
            title="Messages"
          >
            <Icon name="message" />
          </button>
          <button
            type="button"
            className={`sidebar-footer-btn${railSection === "calls" ? " is-active" : ""}`}
            onClick={() => setRailSection("calls")}
            aria-label="Calls"
            aria-current={railSection === "calls" ? "page" : undefined}
            title="Calls"
          >
            <Icon name="phone" />
          </button>
          <button
            type="button"
            className={`sidebar-footer-btn${railSection === "contacts" ? " is-active" : ""}`}
            onClick={() => setRailSection("contacts")}
            aria-label="Contacts"
            aria-current={railSection === "contacts" ? "page" : undefined}
            title="Contacts"
          >
            <Icon name="users" />
          </button>
          <button
            type="button"
            className={`sidebar-footer-btn${railSection === "story" ? " is-active" : ""}`}
            onClick={() => { setRailSection("story"); showStoryComingSoon(); }}
            aria-label="Story"
            aria-current={railSection === "story" ? "page" : undefined}
            title="Story"
          >
            <Icon name="story" />
          </button>
        </nav>
      )}
    </aside>
  );
}

function MessageStatusLines({ seen, pending }: { seen: boolean; pending: boolean }) {
  return (
    <span
      className={`msg-tick msg-lines${pending ? " is-pending" : seen ? " is-seen" : ""}`}
      aria-label={pending ? "Sending" : seen ? "Seen" : "Sent"}
      title={pending ? "Sending" : seen ? "Seen" : "Sent"}
    >
      <span className="msg-line-bar" />
      {seen && !pending && <span className="msg-line-bar" />}
    </span>
  );
}

interface ResolvedReplyQuote {
  parentId: string;
  senderName: string;
  preview: string;
  unavailable: boolean;
}

function MessageRow({
  message,
  own,
  seen,
  showTrailingStatus,
  senderName,
  senderAvatar,
  senderProfile,
  grouped,
  highlighted,
  replyQuote,
  onReply,
  onJumpToMessage,
  onContext,
}: {
  message: ChatMessage;
  own: boolean;
  seen: boolean;
  showTrailingStatus: boolean;
  senderName: string;
  senderAvatar: string;
  senderProfile?: UserProfile | null;
  grouped: boolean;
  highlighted?: boolean;
  replyQuote: ResolvedReplyQuote | null;
  onReply: (message: ChatMessage) => void;
  onJumpToMessage: (messageId: string) => void;
  onContext: (message: ChatMessage, rect: DOMRect) => void;
}) {
  const bubbleRef = useRef<HTMLDivElement>(null);
  const swipeStageRef = useRef<HTMLDivElement>(null);
  const swipeIconRef = useRef<HTMLSpanElement>(null);
  const holdTimer = useRef<number | null>(null);
  const holdTriggered = useRef(false);
  const swipeState = useRef<{
    source: "pointer" | "touch" | null;
    pointerId: number | null;
    startX: number;
    startY: number;
    axis: "x" | "y" | null;
    thresholdReached: boolean;
    offset: number;
  }>({ source: null, pointerId: null, startX: 0, startY: 0, axis: null, thresholdReached: false, offset: 0 });
  const time = formatClock(message.createdAt);
  if (message.kind === "system") return <p className="deleted-account-notice" role="status">{message.text}</p>;

  function openMenu() {
    const rect = bubbleRef.current?.getBoundingClientRect();
    if (rect) onContext(message, rect);
  }
  function cancelHold() {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    holdTimer.current = null;
  }
  function startTouchHold() {
    holdTriggered.current = false;
    cancelHold();
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = null;
      if (!bubbleRef.current?.isConnected) return;
      holdTriggered.current = true;
      openMenu();
    }, 520);
  }
  function beginSwipeGesture(source: "pointer" | "touch", pointerId: number | null, clientX: number, clientY: number) {
    startTouchHold();
    swipeState.current = {
      source,
      pointerId,
      startX: clientX,
      startY: clientY,
      axis: null,
      thresholdReached: false,
      offset: 0,
    };
  }
  function updateSwipeGesture(clientX: number, clientY: number) {
    const state = swipeState.current;
    const dx = clientX - state.startX;
    const dy = clientY - state.startY;
    if (state.axis === null) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      if (Math.abs(dy) >= Math.abs(dx) * 0.85) {
        state.axis = "y";
        cancelHold();
        return;
      }
      const directionalMatch = own ? dx < 0 : dx > 0;
      if (!directionalMatch || Math.abs(dx) <= Math.abs(dy) * 1.25) {
        state.axis = "y";
        return;
      }
      state.axis = "x";
      cancelHold();
    }
    if (state.axis !== "x") return;

    const signedDistance = own ? Math.max(0, -dx) : Math.max(0, dx);
    const dampedOffset = Math.min(SWIPE_REPLY_MAX_OFFSET, signedDistance * 0.72) * (own ? -1 : 1);
    state.offset = dampedOffset;
    if (swipeStageRef.current) {
      swipeStageRef.current.style.transition = "none";
      swipeStageRef.current.style.transform = `translate3d(${dampedOffset}px, 0, 0)`;
    }
    const progress = Math.min(1, signedDistance / SWIPE_REPLY_THRESHOLD);
    if (swipeIconRef.current) {
      swipeIconRef.current.style.opacity = String(progress);
      swipeIconRef.current.style.transform = `scale(${0.75 + 0.25 * progress})`;
      if (signedDistance >= SWIPE_REPLY_THRESHOLD) {
        swipeIconRef.current.classList.add("is-ready");
      } else {
        swipeIconRef.current.classList.remove("is-ready");
      }
    }
    if (!state.thresholdReached && signedDistance >= SWIPE_REPLY_THRESHOLD) {
      state.thresholdReached = true;
      try { navigator.vibrate?.(10); } catch { /* Haptics are optional. */ }
    }
  }
  function resetSwipeVisuals() {
    if (swipeStageRef.current) {
      swipeStageRef.current.style.transition = "transform 0.18s cubic-bezier(0.2, 0.75, 0.25, 1)";
      swipeStageRef.current.style.transform = "";
    }
    if (swipeIconRef.current) {
      swipeIconRef.current.style.opacity = "0";
      swipeIconRef.current.style.transform = "scale(0.75)";
      swipeIconRef.current.classList.remove("is-ready");
    }
    swipeState.current = { source: null, pointerId: null, startX: 0, startY: 0, axis: null, thresholdReached: false, offset: 0 };
  }
  useEffect(() => {
    const bubbleNode = bubbleRef.current;
    return () => {
      if (!bubbleNode?.isConnected) cancelHold();
    };
  }, []);

  return (
    <article id={`msg-${message.id}`} className={`message-row${own ? " is-own" : ""}${grouped ? " is-grouped" : ""}${highlighted ? " is-highlighted" : ""}`}>
      {!own && (
        <AvatarBadge
          className={`message-sender-avatar${grouped ? " is-spacer" : ""}`}
          profile={grouped ? null : senderProfile}
          emoji={grouped ? "" : senderAvatar}
        />
      )}
      <div className="message-row-body">
        {!grouped && (
          <div className="message-meta">
            <strong>{own ? "You" : senderName}</strong>
            <time dateTime={message.createdAt?.toDate?.().toISOString()}>{time || "Sending…"}</time>
            {own && <MessageStatusLines seen={seen} pending={!message.createdAt || Boolean(message.pendingSync)} />}
          </div>
        )}
        <div
          className="message-swipe-container"
          onPointerDown={(event) => {
            holdTriggered.current = false;
            if (event.pointerType === "touch" || event.pointerType === "pen") {
              beginSwipeGesture("pointer", event.pointerId, event.clientX, event.clientY);
            }
          }}
          onPointerMove={(event) => {
            const state = swipeState.current;
            if (state.source !== "pointer" || state.pointerId !== event.pointerId) return;
            updateSwipeGesture(event.clientX, event.clientY);
          }}
          onPointerUp={(event) => {
            cancelHold();
            const state = swipeState.current;
            if (state.source === "pointer" && state.pointerId === event.pointerId) {
              const shouldReply = state.axis === "x" && state.thresholdReached;
              resetSwipeVisuals();
              if (shouldReply) onReply(message);
            }
          }}
          onPointerCancel={(event) => {
            cancelHold();
            if (swipeState.current.source === "pointer" && swipeState.current.pointerId === event.pointerId) resetSwipeVisuals();
          }}
          onTouchStart={(event) => {
            if (swipeState.current.source === "pointer") return;
            holdTriggered.current = false;
            const touchCount = event.touches?.length ?? 0;
            if (touchCount === 1) {
              const touch = event.touches[0];
              beginSwipeGesture("touch", touch.identifier, touch.clientX, touch.clientY);
            } else if (touchCount === 0) {
              startTouchHold();
            }
          }}
          onTouchMove={(event) => {
            const state = swipeState.current;
            if (state.source !== "touch") return;
            const touches = event.touches ? Array.from(event.touches) : [];
            const touch = touches.find((item) => item.identifier === state.pointerId) ?? touches[0];
            if (!touch) return;
            updateSwipeGesture(touch.clientX, touch.clientY);
          }}
          onTouchEnd={() => {
            cancelHold();
            const state = swipeState.current;
            if (state.source === "touch") {
              const shouldReply = state.axis === "x" && state.thresholdReached;
              resetSwipeVisuals();
              if (shouldReply) onReply(message);
            }
          }}
          onTouchCancel={() => {
            cancelHold();
            if (swipeState.current.source === "touch") resetSwipeVisuals();
          }}
        >
          <span ref={swipeIconRef} className={`swipe-reply-indicator${own ? " is-own" : ""}`} aria-hidden="true">
            <Icon name="reply" />
          </span>
          <div ref={swipeStageRef} className="message-bubble-wrap">
            <div
              ref={bubbleRef}
              className={`message-bubble${replyQuote ? " has-reply" : ""}`}
              tabIndex={0}
              aria-label={`Message from ${own ? "you" : senderName}: ${message.text}`}
              onKeyDown={(event) => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  event.preventDefault();
                  openMenu();
                } else if (event.key.toLowerCase() === "r" && !event.metaKey && !event.ctrlKey && !event.altKey) {
                  event.preventDefault();
                  onReply(message);
                }
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                if (holdTriggered.current) {
                  holdTriggered.current = false;
                  return;
                }
                openMenu();
              }}
            >
              {replyQuote && (
                <button
                  type="button"
                  className={`message-reply-quote${replyQuote.unavailable ? " is-unavailable" : ""}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!replyQuote.unavailable) onJumpToMessage(replyQuote.parentId);
                  }}
                  disabled={replyQuote.unavailable}
                  aria-label={replyQuote.unavailable ? "Original message unavailable" : `Jump to original message from ${replyQuote.senderName}`}
                >
                  <strong>{replyQuote.senderName}</strong>
                  <span>{replyQuote.preview}</span>
                </button>
              )}
              <span className="message-bubble-text">{message.text}</span>
            </div>
            <button
              type="button"
              className="message-quick-reply"
              onClick={() => onReply(message)}
              aria-label={`Reply to ${own ? "your message" : senderName}`}
              title="Reply"
            >
              <Icon name="reply" />
            </button>
          </div>
        </div>
        {own && grouped && showTrailingStatus && (
          <div className="message-status-trailing">
            <MessageStatusLines seen={seen} pending={!message.createdAt || Boolean(message.pendingSync)} />
          </div>
        )}
        {message.expiresAt && <span className="message-expiry">Expires {formatClock(message.expiresAt)}</span>}
      </div>
    </article>
  );
}

function NicknameEditor({ conversationId, memberId, value, onSave, onRemove }: { conversationId: string; memberId: string; value: string; onSave: (id: string, value: string) => Promise<void>; onRemove: (id: string) => Promise<void> }) {
  const [draft, setDraft] = useState(value);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(value), [value]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setStatus("");
    try { await onSave(memberId, draft); setStatus("Nickname saved."); }
    catch (error) { setStatus(error instanceof Error ? error.message : "Nickname could not be saved."); }
    finally { setBusy(false); }
  }
  async function remove() {
    setBusy(true); setStatus("");
    try { await onRemove(memberId); setDraft(""); setStatus("Nickname removed."); }
    catch (error) { setStatus(error instanceof Error ? error.message : "Nickname could not be removed."); }
    finally { setBusy(false); }
  }
  return <form className="nickname-editor" onSubmit={(event) => void save(event)}><label className="field-label" htmlFor={`nickname-${conversationId}-${memberId}`}>Your name for this member</label><div className="nickname-editor-row"><input id={`nickname-${conversationId}-${memberId}`} className="text-input" value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={100} placeholder="Use their Cadux name" /><button className="btn btn--primary btn--sm" type="submit" disabled={busy || !draft.trim()}>{busy ? "Saving…" : "Save"}</button>{value && <button className="btn btn--ghost btn--sm" type="button" onClick={() => void remove()} disabled={busy}>Remove</button>}</div>{status && <p className="small-note" role="status">{status}</p>}</form>;
}

function ChatDetails({ conversation, profiles, profileNames, profileAvatars, nicknames, conversationMuted, userId, open, isDrawer, chatTheme, onChangeChatTheme, appTheme, mediaMessages, localMediaByKey, onOpenLightbox, onDownloadMedia, onClose, onSearchThread, onDurationChange, onSaveNickname, onRemoveNickname }: {
  conversation: ConversationItem;
  profiles: Record<string, UserProfile>;
  profileNames: Record<string, string>;
  profileAvatars: Record<string, string>;
  nicknames: Record<string, string>;
  conversationMuted?: boolean;
  userId: string;
  open: boolean;
  isDrawer: boolean;
  chatTheme: ChatThemeId;
  onChangeChatTheme: (themeId: ChatThemeId) => void;
  appTheme: ThemeName;
  mediaMessages: MediaMessage[];
  localMediaByKey: Record<string, LocalMediaEntry>;
  onOpenLightbox: (entry: LocalMediaEntry, media: MediaMessage) => void;
  onDownloadMedia: (media: MediaMessage) => void;
  onClose: () => void;
  onSearchThread: () => void;
  onDurationChange: (seconds: number) => void;
  onSaveNickname: (id: string, value: string) => Promise<void>;
  onRemoveNickname: (id: string) => Promise<void>;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const personalNamesRef = useRef<HTMLElement>(null);
  const disappearingRef = useRef<HTMLSelectElement>(null);
  const appearanceRef = useRef<HTMLButtonElement>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [pinnedExpanded, setPinnedExpanded] = useState(false);
  const [mediaExpanded, setMediaExpanded] = useState(false);
  const [appearanceExpanded, setAppearanceExpanded] = useState(false);
  const muteStorageKey = `cadux-muted-${userId}-${conversation.id}`;
  const [muted, setMuted] = useState<boolean>(() => {
    try { return Boolean(conversationMuted) || localStorage.getItem(muteStorageKey) === "1"; }
    catch { return Boolean(conversationMuted); }
  });

  useEffect(() => {
    try { setMuted(Boolean(conversationMuted) || localStorage.getItem(muteStorageKey) === "1"); }
    catch { setMuted(Boolean(conversationMuted)); }
    setOptionsOpen(false);
    setPinnedExpanded(false);
    setMediaExpanded(false);
    setAppearanceExpanded(false);
  }, [muteStorageKey, conversationMuted]);

  function toggleNotifications() {
    setMuted((current) => {
      const next = !current;
      saveLocalConversationMute(userId, conversation.id, next);
      dispatchNotificationPreferencesChanged();
      void saveConversationMuteState(conversation.id, userId, next).catch(() => undefined);
      return next;
    });
  }

  useEffect(() => {
    if (!optionsOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!optionsRef.current?.contains(event.target as Node)) setOptionsOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOptionsOpen(false); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [optionsOpen]);

  useEffect(() => {
    if (!open || !isDrawer) return;
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { onClose(); return; }
      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'));
      if (!focusable.length) { event.preventDefault(); closeRef.current?.focus(); return; }
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.body.style.overflow = oldOverflow; document.removeEventListener("keydown", keydown); };
  // onClose only changes this component's open state, so keep the listener
  // while the dialog is open instead of re-focusing on every parent render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isDrawer]);

  const members = [
    ...conversation.memberIds.map((id) => ({
      id,
      name: id === userId ? "You" : nicknames[id] || profileNames[id] || "Cadux member",
      avatar: profileAvatars[id] ?? "🙂",
      profile: profiles[id] ?? null,
    })),
    ...Array.from({ length: conversation.deletedParticipantCount ?? 0 }, (_, index) => ({
      id: `deleted-${index}`,
      name: "Deleted Account",
      avatar: "⚪",
      profile: null,
    })),
  ];

  if (!open) return null;

  const panel = (
    <aside
      ref={dialogRef}
      className={`chat-details${isDrawer ? " is-open" : ""}`}
      role={isDrawer ? "dialog" : undefined}
      aria-modal={isDrawer ? "true" : undefined}
      aria-labelledby="details-title"
      aria-label="Conversation details"
    >
      <div className="details-head">
        <h2 id="details-title">Details</h2>
        <div className="details-head-actions" ref={optionsRef}>
          <button
            className="icon-button details-more-button"
            type="button"
            onClick={() => setOptionsOpen((value) => !value)}
            aria-haspopup="menu"
            aria-expanded={optionsOpen}
            aria-label="Conversation options"
            title="Conversation options"
          >
            <Icon name="more" />
          </button>
          {optionsOpen && (
            <div className="details-options-menu" role="menu" aria-label="Conversation options">
              <button type="button" role="menuitem" onClick={() => { setOptionsOpen(false); onSearchThread(); if (isDrawer) onClose(); }}>
                <Icon name="search" />Search messages
              </button>
              <button type="button" role="menuitem" onClick={() => { setOptionsOpen(false); setAppearanceExpanded(true); requestAnimationFrame(() => appearanceRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })); }}>
                <Icon name="sparkle" />Chat appearance
              </button>
              <button type="button" role="menuitem" onClick={() => { setOptionsOpen(false); personalNamesRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }}>
                <Icon name="users" />Personal names
              </button>
              <button type="button" role="menuitem" onClick={() => { setOptionsOpen(false); disappearingRef.current?.focus(); }}>
                <Icon name="clock" />Disappearing messages
              </button>
              {!isDrawer && (
                <button type="button" role="menuitem" onClick={() => { setOptionsOpen(false); onClose(); }}>
                  <Icon name="close" />Hide details
                </button>
              )}
            </div>
          )}
          {isDrawer && <button ref={closeRef} className="icon-button details-close" type="button" onClick={onClose} aria-label="Close details"><Icon name="close" /></button>}
        </div>
      </div>

      <div className="details-hero">
        <AvatarBadge
          className={`details-conversation-avatar${conversation.kind === "group" ? " is-group" : ""}`}
          profile={conversationAvatarProfile(conversation, userId, profiles)}
          emoji={conversationAvatar(conversation, userId, profileAvatars)}
          groupLabel={conversation.kind === "group" ? conversationAvatar(conversation, userId, profileAvatars) : undefined}
        />
        <h3>{conversation.kind === "group" ? conversation.title : conversationTitle(conversation, userId, profileNames, nicknames)}</h3>
        <p className="details-member-count">{conversation.memberIds.length} active {conversation.memberIds.length === 1 ? "member" : "members"}{conversation.deletedParticipantCount ? ` · ${conversation.deletedParticipantCount} deleted account${conversation.deletedParticipantCount === 1 ? "" : "s"}` : ""}</p>
      </div>

      <section className="details-overview" aria-label="Conversation overview">
        <div className="details-row">
          <span className="details-row-label"><Icon name="bell" />Notifications</span>
          <button
            type="button"
            role="switch"
            aria-checked={!muted}
            aria-label="Conversation notifications"
            className={`cadux-switch${!muted ? " is-on" : ""}`}
            onClick={toggleNotifications}
          />
        </div>

        <button type="button" className="details-row details-row-btn" onClick={() => setPinnedExpanded((value) => !value)} aria-expanded={pinnedExpanded}>
          <span className="details-row-label"><Icon name="pin" />Pinned messages</span>
          <span className="details-row-count">0</span>
        </button>
        {pinnedExpanded && <p className="small-note details-row-note">No pinned messages in this conversation yet.</p>}

        <button
          ref={appearanceRef}
          type="button"
          className="details-row details-row-btn"
          onClick={() => setAppearanceExpanded((value) => !value)}
          aria-expanded={appearanceExpanded}
        >
          <span className="details-row-label"><Icon name="sparkle" />Chat appearance</span>
          <span className="details-theme-pill">
            <span
              className="details-theme-dot"
              style={{ background: `linear-gradient(135deg, ${getChatThemePreset(chatTheme).swatchPrimary}, ${getChatThemePreset(chatTheme).swatchSecondary})` }}
              aria-hidden="true"
            />
            <span>{getChatThemePreset(chatTheme).label}</span>
          </span>
        </button>
        {appearanceExpanded && (
          <div className="chat-theme-picker" role="region" aria-label="Chat appearance themes">
            <div
              className="chat-theme-live-preview"
              style={getChatThemeCssVars(chatTheme, appTheme)}
              data-chat-theme={chatTheme}
              aria-hidden="true"
            >
              <span className="chat-theme-preview-bubble is-peer">Liquid Glass</span>
              <span className="chat-theme-preview-bubble is-own">Just for this chat</span>
            </div>
            <div className="chat-theme-grid">
              {CHAT_THEME_PRESETS.map((preset) => {
                const selectedTheme = chatTheme === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`chat-theme-option${selectedTheme ? " is-selected" : ""}`}
                    onClick={() => onChangeChatTheme(preset.id)}
                    aria-pressed={selectedTheme}
                    data-theme-option={preset.id}
                  >
                    <span
                      className="chat-theme-swatch"
                      style={{
                        background: `radial-gradient(circle at 28% 28%, ${preset.swatchAccent}, ${preset.swatchPrimary} 55%, ${preset.swatchSecondary})`,
                      }}
                      aria-hidden="true"
                    />
                    <span className="chat-theme-copy">
                      <strong>{preset.label}</strong>
                      <small>{preset.subtitle}</small>
                    </span>
                    {selectedTheme && <Icon name="check" className="chat-theme-check" />}
                  </button>
                );
              })}
            </div>
            <p className="small-note chat-theme-note">Applies a frosted Liquid Glass theme to this conversation on this device.</p>
          </div>
        )}

        <DetailsSharedMediaSection
          mediaMessages={mediaMessages}
          localMediaByKey={localMediaByKey}
          userId={userId}
          mediaExpanded={mediaExpanded}
          onToggleExpanded={() => setMediaExpanded((value) => !value)}
          onOpenLightbox={onOpenLightbox}
          onDownloadMedia={onDownloadMedia}
        />
      </section>

      <section className="details-section"><h4>Members</h4><ul className="details-members">{members.map((member) => <li className="details-member" key={member.id}><AvatarBadge className="details-member-avatar" profile={member.profile} emoji={member.avatar} />{member.name}</li>)}</ul></section>
      <section className="details-section" ref={personalNamesRef}><h4>Personal names</h4><p className="small-note">Only you can see these names. They do not change anyone’s username or profile.</p>{conversation.memberIds.filter((id) => id !== userId).map((id) => <NicknameEditor key={id} conversationId={conversation.id} memberId={id} value={nicknames[id] ?? ""} onSave={onSaveNickname} onRemove={onRemoveNickname} />)}</section>
      <section className="details-section"><label htmlFor="disappearing-duration">Disappearing messages</label><select ref={disappearingRef} id="disappearing-duration" value={conversation.disappearingAfterSeconds} onChange={(event) => onDurationChange(Number(event.target.value))}><option value={0}>Off</option><option value={60}>After 1 minute</option><option value={3600}>After 1 hour</option><option value={86400}>After 24 hours</option><option value={604800}>After 7 days</option></select><p className="small-note">Expiry is enforced for direct reads, but expiring message history and sending are unavailable until a trusted expiry-aware reader is deployed. Physical removal requires a Firestore TTL policy and can be delayed.</p></section>
      <div className="encryption-note"><Icon name="lock" /><span><strong>Relay &amp; transport protection</strong><small>HTTPS transport and Backblaze SSE-B2 at rest with device-scoped media delivery. End-to-end encryption is planned for a future phase.</small></span></div>
    </aside>
  );

  if (!isDrawer) return panel;
  return createPortal(
    <div className="details-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      {panel}
    </div>,
    document.body,
  );
}

type ChatLockDialogMode = "create" | "unlock" | "remove";

interface ChatLockDialogProps {
  mode: ChatLockDialogMode;
  conversationTitle: string;
  legacyLocked?: boolean;
  onCancel: () => void;
  onSubmit: (password: string, confirmation: string) => Promise<void>;
}

function ChatLockDialog({ mode, conversationTitle: title, legacyLocked = false, onCancel, onSubmit }: ChatLockDialogProps) {
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const needsConfirmation = mode === "create";
  const heading = mode === "create" ? "Set a chat password" : mode === "remove" ? "Remove chat lock" : "Unlock chat";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await onSubmit(password, confirmation);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The chat password could not be verified.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="chat-lock-backdrop" role="presentation">
      <form className="chat-lock-dialog" role="dialog" aria-modal="true" aria-labelledby="chat-lock-title" onSubmit={(event) => void submit(event)}>
        <h2 id="chat-lock-title">{heading}</h2>
        <p>{legacyLocked
          ? `This chat has an older lock. Set a new password for “${title}” before opening it.`
          : mode === "create"
            ? `Create a separate password for “${title}”. It is required each time you open this chat.`
            : mode === "remove"
              ? `Enter this chat’s password to remove its lock.`
              : `Enter the password for “${title}”.`}</p>
        <label className="field-label" htmlFor="chat-lock-password">Chat password</label>
        <input
          autoFocus
          className="text-input"
          id="chat-lock-password"
          type="password"
          autoComplete={needsConfirmation ? "new-password" : "current-password"}
          minLength={needsConfirmation ? 8 : undefined}
          maxLength={128}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        {needsConfirmation && <>
          <label className="field-label" htmlFor="chat-lock-confirmation">Confirm password</label>
          <input
            className="text-input"
            id="chat-lock-confirmation"
            type="password"
            autoComplete="new-password"
            minLength={8}
            maxLength={128}
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            required
          />
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="chat-lock-dialog-actions">
          <button className="btn btn--ghost" type="button" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="btn btn--primary" type="submit" disabled={busy}>{busy ? "Verifying…" : mode === "create" ? "Set password" : mode === "remove" ? "Remove lock" : "Unlock chat"}</button>
        </div>
      </form>
    </div>
  );
}

export function ChatPage() {
  const { user } = useAuth();
  const optionalTheme = useOptionalTheme();
  const appTheme: ThemeName = optionalTheme?.theme
    ?? (typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark");
  const callContext = useOptionalCall();
  const startCall = callContext?.startCall ?? (async () => undefined);
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const inlineDetailsViewport = useMediaMatches("(min-width: 1200px)");
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [profiles, setProfiles] = useState<Record<string, UserProfile>>({});
  const [loading, setLoading] = useState(true);
  const [messageQueryResults, setMessageQueryResults] = useState<ChatMessage[]>([]);
  const [latestMessage, setLatestMessage] = useState<{ conversationId: string; messageId: string; message: ChatMessage | null } | null>(null);
  const [messageLoading, setMessageLoading] = useState(false);
  const [messagesConversationId, setMessagesConversationId] = useState("");
  const [error, setError] = useState("");
  const [messageError, setMessageError] = useState("");
  const [latestMessageError, setLatestMessageError] = useState("");
  const [draft, setDraft] = useState("");
  const [selectedChatTheme, setSelectedChatTheme] = useState<ChatThemeId>(() => (
    user && conversationId ? loadConversationChatTheme(user.uid, conversationId) : "default"
  ));
  const [detailsDesktopOpen, setDetailsDesktopOpen] = useState(true);
  const [detailsDrawerOpen, setDetailsDrawerOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [durationError, setDurationError] = useState("");
  const [headerNotice, setHeaderNotice] = useState("");
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearch, setThreadSearch] = useState("");
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [stagedAttachments, setStagedAttachments] = useState<Array<{
    id: string;
    input: QueuedMediaInput;
    mediaCategory: "image" | "video" | "audio" | "document";
    previewUrl?: string;
    objectUrlToRevoke?: string;
  }>>([]);
  const [mediaMessages, setMediaMessages] = useState<MediaMessage[]>([]);
  const [uploadJobs, setUploadJobs] = useState<MediaUploadJob[]>([]);
  const [downloadJobs, setDownloadJobs] = useState<MediaDownloadJob[]>([]);
  const [localMediaByKey, setLocalMediaByKey] = useState<Record<string, LocalMediaEntry>>({});
  const [localCacheRevision, setLocalCacheRevision] = useState(0);
  const [lightboxState, setLightboxState] = useState<{ entry: LocalMediaEntry; media: MediaMessage } | null>(null);
  const [isDragOverThread, setIsDragOverThread] = useState(false);
  const attachMenuWrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const stagedAttachmentsRef = useRef(stagedAttachments);
  stagedAttachmentsRef.current = stagedAttachments;
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [memberStates, setMemberStates] = useState<Record<string, ConversationViewState>>({});
  const [authenticatedUnlockId, setAuthenticatedUnlockId] = useState<string | null>(null);
  const [chatAccessError, setChatAccessError] = useState("");
  const [chatLockDialog, setChatLockDialog] = useState<{ conversationId: string; mode: ChatLockDialogMode; legacyLocked: boolean } | null>(null);
  const [readReceipts, setReadReceipts] = useState<Record<string, ConversationReadReceipt>>({});
  const [notesByUser, setNotesByUser] = useState<Record<string, UserNote>>({});
  const [notesError, setNotesError] = useState("");
  const [contextMenu, setContextMenu] = useState<{ message: ChatMessage; left: number; top: number; own: boolean } | null>(null);
  const [actionToast, setActionToast] = useState("");
  const [replyTarget, setReplyTarget] = useState<MessageReplyMetadata | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [outboxMessages, setOutboxMessages] = useState<OutboxMessage[]>(() => (user ? getOutboxMessages(user.uid) : []));
  const [archivedRecords, setArchivedRecords] = useState<BackedUpMessageRecord[]>([]);
  const [showArchivedHistory, setShowArchivedHistory] = useState(false);
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const detailsWasOpen = useRef(false);
  const messageListRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const sendButtonRef = useRef<HTMLButtonElement>(null);
  const emojiWrapRef = useRef<HTMLDivElement>(null);
  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const messageScrollFrame = useRef<number | null>(null);
  const shouldFollowLatest = useRef(true);
  const lastMessageScrollTop = useRef(0);
  const pendingSendScroll = useRef(false);
  const composerFocusedRef = useRef(false);
  const preserveFocusOnSendRef = useRef(false);
  const highlightTimerRef = useRef<number | null>(null);
  const lastRenderedMessage = useRef<{ conversationId: string; messageId: string | null }>({ conversationId: "", messageId: null });
  const profileNames = useMemo(() => Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id, profile.username ? `@${profile.username}` : profile.displayName])), [profiles]);
  const profileAvatars = useMemo(() => Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id, profile.profileAvatar ?? "🙂"])), [profiles]);
  const conversationIds = useMemo(() => conversations.map((item) => item.id).sort(), [conversations]);
  const conversationIdsKey = conversationIds.join("|");
  const peerMembersKey = useMemo(
    () => conversations.map((item) => `${item.id}:${item.kind}:${item.memberIds.slice().sort().join(",")}`).sort().join("|"),
    [conversations],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const noteConnections = useMemo(() => (user ? collectNoteConnections(user.uid, conversations) : []), [user?.uid, peerMembersKey]);
  const noteConnectionsKey = useMemo(
    () => noteConnections.map((item) => `${item.peerId}:${item.conversationId}`).sort().join("|"),
    [noteConnections],
  );
  const notePeers = useMemo<ConnectedNotePeer[]>(() => {
    if (!user) return [];
    const byUid = new Map<string, ConnectedNotePeer>();
    for (const conversation of conversations) {
      for (const memberId of conversation.memberIds) {
        if (!memberId || memberId === user.uid) continue;
        const existing = byUid.get(memberId);
        const profile = profiles[memberId];
        const directNickname = conversation.kind === "direct" ? memberStates[conversation.id]?.nicknames[memberId] : undefined;
        const displayName = directNickname || profile?.displayName || (profile?.username ? `@${profile.username}` : "Cadux member");
        if (!existing) {
          byUid.set(memberId, {
            uid: memberId,
            name: displayName,
            username: profile?.username || undefined,
            avatar: profile?.profileAvatar ?? "🙂",
            profile: profile ?? null,
            conversationId: conversation.id,
          });
        } else if (conversation.kind === "direct") {
          byUid.set(memberId, {
            ...existing,
            name: directNickname || existing.name,
            profile: profile ?? existing.profile,
            conversationId: conversation.id,
          });
        }
      }
    }
    return Array.from(byUid.values());
  }, [conversations, memberStates, profiles, user]);

  const selected = conversations.find((conversation) => conversation.id === conversationId);
  const selectedViewState = selected ? memberStates[selected.id] : undefined;
  const chatAccessRestricted = Boolean(selected && (
    !selectedViewState?.loaded
    || selectedViewState.deletedAt !== null
    || (selectedViewState.locked && authenticatedUnlockId !== selected.id)
  ));
  const conversationIdRef = useRef(conversationId);
  useEffect(() => {
    const previous = conversationIdRef.current;
    if (previous && previous !== conversationId) {
      setAuthenticatedUnlockId((current) => current === previous ? null : current);
    }
    conversationIdRef.current = conversationId;
  }, [conversationId]);
  useEffect(() => {
    setAuthenticatedUnlockId(null);
    setChatLockDialog(null);
  }, [user?.uid]);
  useEffect(() => {
    const relock = () => {
      if (document.visibilityState !== "visible") setAuthenticatedUnlockId(null);
    };
    const onPageHide = () => setAuthenticatedUnlockId(null);
    document.addEventListener("visibilitychange", relock);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", relock);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);
  const messages = useMemo(() => {
    const merged = new Map(messageQueryResults.map((message) => [message.id, message]));
    if (latestMessage?.message
      && latestMessage.conversationId === conversationId
      && latestMessage.messageId === selected?.lastMessageId) {
      merged.set(latestMessage.message.id, latestMessage.message);
    }
    return Array.from(merged.values()).sort((left, right) => {
      const leftMs = left.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
      const rightMs = right.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
      return leftMs - rightMs || left.id.localeCompare(right.id);
    });
  }, [messageQueryResults, latestMessage, conversationId, selected?.lastMessageId]);
  const nicknames = selected ? memberStates[selected.id]?.nicknames ?? {} : {};
  const hiddenMessageIds = useMemo(() => new Set(selected ? memberStates[selected.id]?.hiddenMessageIds ?? [] : []), [selected?.id, memberStates]);
  const outboxForConversation = useMemo(() => {
    if (!conversationId) return [];
    const confirmedIds = new Set(messages.filter((message) => !message.pendingSync).map((message) => message.id));
    return outboxMessages.filter((item) => item.conversationId === conversationId && !confirmedIds.has(item.messageId));
  }, [conversationId, messages, outboxMessages]);
  const outboxMessageIds = useMemo(() => new Set(outboxForConversation.map((item) => item.messageId)), [outboxForConversation]);
  const visibleMessages = useMemo(
    () => messages.filter((message) => !hiddenMessageIds.has(message.id) && !(message.pendingSync && outboxMessageIds.has(message.id))),
    [messages, hiddenMessageIds, outboxMessageIds],
  );
  const archivedSenderNames = useMemo(() => {
    const names: Record<string, string> = {};
    for (const record of archivedRecords) {
      if (record.senderId && !names[record.senderId]) {
        names[record.senderId] = record.senderUsername ? `@${record.senderUsername}` : record.senderDisplayName;
      }
    }
    return names;
  }, [archivedRecords]);
  const archivedOnlyMessages = useMemo<ChatMessage[]>(() => {
    if (!archivedRecords.length) return [];
    const liveIds = new Set(visibleMessages.map((item) => item.id));
    // Live Firestore currently returns up to the newest 100 permanent messages without
    // automatic archiving deletion. Any backup record absent inside the active window
    // (or when total live messages < 100) was deleted from Firestore ("Delete for everyone")
    // and must not be resurrected inline.
    if (visibleMessages.length < 100) {
      return [];
    }
    let oldestLiveMs = Number.POSITIVE_INFINITY;
    for (const liveMsg of visibleMessages) {
      const ms = liveMsg.createdAt?.toMillis?.();
      if (typeof ms === "number" && Number.isFinite(ms) && ms < oldestLiveMs) {
        oldestLiveMs = ms;
      }
    }
    if (!Number.isFinite(oldestLiveMs)) {
      return [];
    }
    return archivedRecords
      .filter((record) => !liveIds.has(record.id) && !hiddenMessageIds.has(record.id) && record.createdAtMs <= oldestLiveMs)
      .map((record) => ({
        id: record.id,
        senderId: record.senderId,
        text: record.text,
        kind: record.kind,
        ...(record.parentMessageId ? { parentMessageId: record.parentMessageId } : {}),
        ...(record.replyTo ? { replyTo: record.replyTo } : {}),
        createdAt: Timestamp.fromMillis(record.createdAtMs),
        neverExpires: record.neverExpires,
        expiresAt: record.expiresAtMs ? Timestamp.fromMillis(record.expiresAtMs) : null,
      }))
      .sort((left, right) => {
        const leftMs = left.createdAt?.toMillis?.() ?? 0;
        const rightMs = right.createdAt?.toMillis?.() ?? 0;
        return leftMs - rightMs || left.id.localeCompare(right.id);
      });
  }, [archivedRecords, visibleMessages, hiddenMessageIds]);
  const mergedThreadMessages = useMemo(() => {
    if (!archivedOnlyMessages.length) return visibleMessages;
    if (visibleMessages.length === 0 || showArchivedHistory) {
      return [...archivedOnlyMessages, ...visibleMessages].sort((left, right) => {
        const leftMs = left.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
        const rightMs = right.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER;
        return leftMs - rightMs || left.id.localeCompare(right.id);
      });
    }
    return visibleMessages;
  }, [archivedOnlyMessages, visibleMessages, showArchivedHistory]);
  const messageById = useMemo(() => new Map(mergedThreadMessages.map((item) => [item.id, item])), [mergedThreadMessages]);
  const displayedMessages = useMemo(() => {
    const term = threadSearch.trim().toLowerCase();
    if (!threadSearchOpen || !term) return mergedThreadMessages;
    return mergedThreadMessages.filter((message) => message.text.toLowerCase().includes(term));
  }, [threadSearch, threadSearchOpen, mergedThreadMessages]);
  const displayedMediaMessages = useMemo(() => {
    const activeUploadMediaIds = new Set(
      uploadJobs
        .filter((j) => j.conversationId === conversationId && j.mediaId && j.status !== "failed" && j.status !== "cancelled")
        .map((j) => j.mediaId as string),
    );
    const term = threadSearch.trim().toLowerCase();
    return mediaMessages.filter((media) => {
      if (media.status === "uploading" && activeUploadMediaIds.has(media.mediaId)) {
        return false;
      }
      if (!threadSearchOpen || !term) return true;
      const name = (media.mediaMetadata?.fileName || "").toLowerCase();
      const cap = (media.mediaMetadata?.caption || "").toLowerCase();
      return name.includes(term) || cap.includes(term);
    });
  }, [mediaMessages, uploadJobs, conversationId, threadSearch, threadSearchOpen]);

  const conversationUploadJobs = useMemo(() => {
    if (!conversationId) return [];
    const terminalMediaIds = new Set(
      mediaMessages
        .filter((m) => m.status !== "uploading")
        .map((m) => m.mediaId),
    );
    const term = threadSearch.trim().toLowerCase();
    return uploadJobs.filter((job) => {
      if (job.conversationId !== conversationId) return false;
      if (job.mediaId && terminalMediaIds.has(job.mediaId)) return false;
      if (!threadSearchOpen || !term) return true;
      return job.fileName.toLowerCase().includes(term) || (job.caption || "").toLowerCase().includes(term);
    });
  }, [uploadJobs, mediaMessages, conversationId, threadSearch, threadSearchOpen]);

  const timelineItems = useMemo(() => {
    type TimelineItem =
      | { kind: "text"; sortMs: number; tieId: string; senderId: string; createdAt: Timestamp | null; message: ChatMessage }
      | { kind: "media"; sortMs: number; tieId: string; senderId: string; createdAt: Timestamp | null; media: MediaMessage };

    const items: TimelineItem[] = [
      ...displayedMessages.map((message) => ({
        kind: "text" as const,
        sortMs: message.createdAt?.toMillis?.() ?? Number.MAX_SAFE_INTEGER,
        tieId: `msg:${message.id}`,
        senderId: message.senderId,
        createdAt: message.createdAt,
        message,
      })),
      ...displayedMediaMessages.map((media) => ({
        kind: "media" as const,
        sortMs: media.createdAt?.toMillis?.() ?? Date.now(),
        tieId: `media:${media.mediaId}`,
        senderId: media.senderId,
        createdAt: media.createdAt,
        media,
      })),
    ];
    return items.sort((a, b) => a.sortMs - b.sortMs || a.tieId.localeCompare(b.tieId));
  }, [displayedMessages, displayedMediaMessages]);

  const displayedOutbox = useMemo(() => {
    const term = threadSearch.trim().toLowerCase();
    if (!threadSearchOpen || !term) return outboxForConversation;
    return outboxForConversation.filter((item) => item.text.toLowerCase().includes(term));
  }, [outboxForConversation, threadSearch, threadSearchOpen]);
  const messageIndexMap = useMemo(() => new Map(messages.map((item, idx) => [item.id, idx])), [messages]);
  const peerReceipts = useMemo(
    () => Object.values(readReceipts).filter((receipt) => receipt.userId !== user?.uid),
    [readReceipts, user?.uid],
  );
  function isMessageSeenByPeer(message: ChatMessage): boolean {
    if (!message.createdAt || typeof message.createdAt.toMillis !== "function" || !peerReceipts.length) return false;
    const msgIdx = messageIndexMap.get(message.id);
    const msgMillis = message.createdAt.toMillis();
    return peerReceipts.some((receipt) => {
      const receiptIdx = messageIndexMap.get(receipt.lastReadMessageId);
      if (msgIdx !== undefined && receiptIdx !== undefined && receiptIdx >= msgIdx) return true;
      return Boolean(
        receipt.lastReadAt
        && typeof receipt.lastReadAt.toMillis === "function"
        && receipt.lastReadAt.toMillis() >= msgMillis,
      );
    });
  }
  function isMediaSeenByPeer(media: MediaMessage): boolean {
    if (
      media.status === "uploading"
      || media.status === "deleted_by_sender"
      || media.status === "aborted"
      || !media.createdAt
      || typeof media.createdAt.toMillis !== "function"
      || !peerReceipts.length
    ) {
      return false;
    }
    const mediaMillis = media.createdAt.toMillis();
    return peerReceipts.some((receipt) => Boolean(
      receipt.lastReadAt
      && typeof receipt.lastReadAt.toMillis === "function"
      && receipt.lastReadAt.toMillis() >= mediaMillis,
    ));
  }
  const readUpdates = useRef(new Map<string, { messageId: string; marker: string; promise: Promise<boolean> }>());
  const showInlineDetails = Boolean(selected && inlineDetailsViewport && detailsDesktopOpen);
  const showDrawerDetails = Boolean(selected && !inlineDetailsViewport && detailsDrawerOpen);

  function markReadOnce(
    conversationIdValue: string,
    userId: string,
    messageId: string,
    options?: { refreshTimestamp?: boolean; marker?: string },
  ): Promise<boolean> {
    const key = `${userId}:${conversationIdValue}`;
    const marker = options?.marker ?? messageId;
    const existing = readUpdates.current.get(key);
    if (existing?.messageId === messageId && existing?.marker === marker) return existing.promise;
    const loaded = loadNotifiedMessageMap(userId);
    if (loaded.map[conversationIdValue] !== messageId) {
      loaded.map[conversationIdValue] = messageId;
      persistNotifiedMessageMap(userId, loaded.map);
    }
    if (isAndroidNative()) {
      void markAndroidLastNotifiedMessage(conversationIdValue, messageId);
    }
    let promise: Promise<boolean>;
    const previousWrite = existing?.promise.catch(() => false) ?? Promise.resolve(false);
    promise = previousWrite.then(() => markConversationRead(conversationIdValue, userId, messageId, options)).catch((caught) => {
      if (readUpdates.current.get(key)?.promise === promise) readUpdates.current.delete(key);
      throw caught;
    });
    readUpdates.current.set(key, { messageId, marker, promise });
    return promise;
  }

  useEffect(() => {
    if (!user) { setConversations([]); setLoading(false); return; }
    setLoading(true);
    return subscribeConversations(user.uid, (items) => { setConversations(items); setLoading(false); setError(""); }, (caught) => {
      if (import.meta.env.DEV) console.error("[cadux] conversation subscription failed", caught);
      setError(errorText(caught, "Could not load your conversations."));
      setLoading(false);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid]);

  useEffect(() => {
    if (!user || !conversationIds.length) { setMemberStates({}); return; }
    return subscribeConversationViewStates(conversationIds, user.uid, setMemberStates, (caught) => {
      if (import.meta.env.DEV) console.error("[cadux] conversation member state subscription failed", caught);
    });
  // conversationIdsKey is the stable dependency; previews do not restart listeners.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, conversationIdsKey]);

  useEffect(() => {
    if (!user) { setNotesByUser({}); setNotesError(""); return; }
    return subscribeConnectedNotes(user.uid, conversations, (next) => {
      setNotesByUser(next);
      setNotesError("");
    }, (caught) => {
      if (import.meta.env.DEV) console.error("[cadux] notes subscription failed", caught);
      setNotesError(errorText(caught, "Could not load Cadux Notes."));
    });
  // peerMembersKey prevents re-subscribing to notes on every chat preview update.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, peerMembersKey]);

  useEffect(() => {
    if (!user || loading || !notesByUser[user.uid]) return;
    void syncNoteConnections(user.uid, noteConnections).catch((caught) => {
      if (import.meta.env.DEV) console.error("[cadux] note connection sync failed", caught);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, loading, noteConnectionsKey, notesByUser[user?.uid ?? ""]?.updatedAt]);

  useEffect(() => {
    if (!user) return;
    const peerIds = Array.from(new Set([
      user.uid,
      ...conversations.flatMap((conversation) => [
        ...conversation.memberIds.filter((id) => id !== user.uid),
      ]),
      ...messages.map((message) => message.senderId).filter((senderId) => senderId !== "deleted-account"),
    ])).filter((id) => !profiles[id]);
    if (!peerIds.length) return;
    let cancelled = false;
    void Promise.all(peerIds.map(async (id) => [id, await getUserProfile(id)] as const)).then((results) => {
      if (cancelled) return;
      setProfiles((current) => ({ ...current, ...Object.fromEntries(results.filter((result): result is readonly [string, UserProfile] => result[1] !== null)) }));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversations, messages, profiles, user?.uid]);

  useEffect(() => {
    if (!user) return;
    const subscribedIds = Array.from(new Set([
      user.uid,
      ...(selected?.memberIds ?? []),
    ])).filter((id) => id && id !== "deleted-account" && id !== "system");
    if (!subscribedIds.length || typeof subscribeUserProfile !== "function") return;
    const unsubs = subscribedIds.map((id) => subscribeUserProfile(id, (nextProfile) => {
      if (!nextProfile) return;
      setProfiles((current) => ({ ...current, [id]: nextProfile }));
    }));
    return () => { unsubs.forEach((unsub) => unsub()); };
  }, [user?.uid, selected?.id, selected?.memberIds?.join(",")]);

  useEffect(() => {
    setHeaderNotice("");
    setThreadSearchOpen(false);
    setThreadSearch("");
    setAttachMenuOpen(false);
    setLightboxState(null);
    setEmojiPickerOpen(false);
    setDetailsDrawerOpen(false);
    setReplyTarget(null);
    setHighlightedMessageId(null);
    setShowArchivedHistory(false);
  }, [conversationId]);

  useEffect(() => () => {
    for (const item of stagedAttachmentsRef.current) {
      if (item.objectUrlToRevoke) URL.revokeObjectURL(item.objectUrlToRevoke);
    }
  }, []);

  useEffect(() => {
    if (!user?.uid) {
      setUploadJobs([]);
      setDownloadJobs([]);
      setLocalMediaByKey({});
      return;
    }
    const unsubUp = subscribeUploadJobs(setUploadJobs);
    const unsubDown = subscribeDownloadJobs(setDownloadJobs);
    const unsubLocal = subscribeLocalMediaUpdates(() => setLocalCacheRevision((n) => n + 1));

    if (resolveMediaWorkerBaseUrl()) {
      void ensureMediaDeviceRegistered(user)
        .then(({ deviceId }) => {
          if (isAndroidNative()) {
            return syncAndroidMediaWorkerConfig({
              mediaWorkerUrl: resolveMediaWorkerBaseUrl(),
              firebaseProjectId: activeFirebaseProjectId,
              uid: user.uid,
              deviceId,
            });
          }
          return undefined;
        })
        .catch(() => undefined);
    }

    return () => {
      unsubUp();
      unsubDown();
      unsubLocal();
    };
  }, [user]);

  const selectedId = selected?.id ?? "";
  const selectedDisappearingSeconds = selected?.disappearingAfterSeconds ?? 0;

  useEffect(() => {
    if (!user?.uid || !conversationId) {
      setArchivedRecords([]);
      return;
    }
    let cancelled = false;
    void getArchivedMessagesForConversation(user.uid, conversationId).then((items) => {
      if (!cancelled) setArchivedRecords(items);
    }).catch(() => {
      if (!cancelled) setArchivedRecords([]);
    });
    return () => {
      cancelled = true;
    };
  }, [user?.uid, conversationId, selectedId]);

  useEffect(() => {
    if (!user?.uid) {
      setOutboxMessages([]);
      return undefined;
    }
    return subscribeOutbox(user.uid, setOutboxMessages);
  }, [user?.uid]);

  useEffect(() => {
    if (!user?.uid || !conversationId || messagesConversationId !== conversationId) return;
    const confirmedIds = new Set(messages.filter((message) => !message.pendingSync).map((message) => message.id));
    reconcileOutboxWithServerMessages(user.uid, conversationId, confirmedIds);
  }, [user?.uid, conversationId, messagesConversationId, messages]);

  useEffect(() => {
    if (!conversationId || !selectedId || !selectedViewState?.loaded
      || selectedViewState.deletedAt !== null
      || (selectedViewState.locked && authenticatedUnlockId !== selectedId)) {
      setMessageQueryResults([]);
      setMessagesConversationId("");
      setMessageLoading(Boolean(selected && !selectedViewState?.loaded));
      setLatestMessage(null);
      return;
    }
    setMessageQueryResults([]); setMessagesConversationId("");
    setMessageLoading(true); setMessageError("");
    return subscribeMessages(conversationId, selectedDisappearingSeconds, (items) => { setMessageQueryResults(items); setMessagesConversationId(conversationId); setMessageLoading(false); setMessageError(""); }, (caught) => {
      if (import.meta.env.DEV) console.error("[cadux] message subscription failed", caught);
      setMessageError(errorText(caught, "Could not load messages. Check the Firestore indexes and try again."));
      setMessageLoading(false);
    });
  }, [conversationId, selectedId, selectedViewState?.loaded, selectedViewState?.deletedAt, selectedViewState?.locked, authenticatedUnlockId, selectedDisappearingSeconds]);

  useEffect(() => {
    const latestMessageId = selected?.lastMessageId;
    if (!conversationId || !selectedId || !latestMessageId || chatAccessRestricted
      || selectedDisappearingSeconds > 0 || selected?.lastMessageText === "Disappearing message") {
      setLatestMessage(null);
      setLatestMessageError("");
      return undefined;
    }
    let active = true;
    setLatestMessage(null);
    const unsubscribe = subscribeMessageById(conversationId, latestMessageId, (message) => {
      if (!active) return;
      setLatestMessage({ conversationId, messageId: latestMessageId, message });
      setLatestMessageError(!message && selected?.lastMessageText !== "Message deleted"
        ? "The latest message referenced by this conversation could not be loaded."
        : "");
    }, (caught) => {
      if (!active) return;
      if (import.meta.env.DEV) console.error("[cadux] latest message verification failed", caught);
      setLatestMessageError(errorText(caught, "Could not verify the latest message."));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [conversationId, selectedId, selected?.lastMessageId, selected?.lastMessageText, selectedDisappearingSeconds, chatAccessRestricted]);

  useEffect(() => {
    if (!conversationId || !selectedId || chatAccessRestricted) { setReadReceipts({}); return; }
    return subscribeConversationReadReceipts(conversationId, setReadReceipts, (caught) => {
      if (import.meta.env.DEV) console.error("[cadux] read receipt subscription failed", caught);
    });
  }, [conversationId, selectedId, chatAccessRestricted]);

  useEffect(() => {
    if (!conversationId || !selectedId || chatAccessRestricted) {
      setMediaMessages([]);
      return;
    }
    return subscribeConversationMedia(conversationId, setMediaMessages, (caught) => {
      if (import.meta.env.DEV) console.error("[cadux] media subscription failed", caught);
    });
  }, [conversationId, selectedId, chatAccessRestricted]);

  useEffect(() => {
    if (!user || !conversationId || !mediaMessages.length) {
      if (!conversationId) setLocalMediaByKey({});
      return;
    }
    let active = true;
    void (async () => {
      const updates: Record<string, LocalMediaEntry> = {};
      for (const media of mediaMessages) {
        const key = `${user.uid}:${media.conversationId}:${media.mediaId}`;
        if (media.status === "deleted_by_sender" || media.status === "aborted") {
          await deleteLocalMediaEntry(user.uid, media.conversationId, media.mediaId);
          continue;
        }
        const entry = await getLocalMediaEntry(user.uid, media.conversationId, media.mediaId);
        if (entry) {
          updates[key] = entry;
        }
      }
      if (active) {
        setLocalMediaByKey((prev) => ({ ...prev, ...updates }));
      }
    })();
    return () => { active = false; };
  }, [user, conversationId, mediaMessages, localCacheRevision]);

  useEffect(() => {
    if (!user || !conversationId || chatAccessRestricted) return;
    const runReconcile = () => {
      if (mediaMessages.length) {
        void reconcilePendingConversationMedia({ user, mediaItems: mediaMessages });
      }
      if (isAndroidNative()) {
        void enqueueAndroidBackgroundMediaSync({ conversationId });
      }
    };
    runReconcile();
    const onVisible = () => {
      if (document.visibilityState === "visible") runReconcile();
    };
    window.addEventListener("online", runReconcile);
    window.addEventListener("cadux:app-resume", runReconcile);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", runReconcile);
      window.removeEventListener("cadux:app-resume", runReconcile);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [user, conversationId, chatAccessRestricted, mediaMessages]);

  useEffect(() => {
    if (!attachMenuOpen) return;
    const close = (event: Event) => {
      if (event.type === "keydown" && (event as KeyboardEvent).key === "Escape") setAttachMenuOpen(false);
      if (event.type === "pointerdown" && !attachMenuWrapRef.current?.contains(event.target as Node)) setAttachMenuOpen(false);
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", close);
    return () => {
      document.removeEventListener("keydown", close);
      document.removeEventListener("pointerdown", close);
    };
  }, [attachMenuOpen]);

  useLayoutEffect(() => {
    if (!selected || messagesConversationId !== selected.id || messageLoading) {
      if (!selected) lastRenderedMessage.current = { conversationId: "", messageId: null };
      return;
    }
    const latest = displayedOutbox.at(-1)?.messageId
      ?? conversationUploadJobs.at(-1)?.localId
      ?? timelineItems.at(-1)?.tieId
      ?? null;
    const latestSenderId = displayedOutbox.length || conversationUploadJobs.length
      ? user?.uid
      : timelineItems.at(-1)?.senderId;
    const previous = lastRenderedMessage.current;
    const conversationChanged = previous.conversationId !== selected.id;
    if (conversationChanged) {
      shouldFollowLatest.current = true;
      lastMessageScrollTop.current = messageListRef.current?.scrollTop ?? 0;
    }
    const hasNewLatest = !conversationChanged && Boolean(latest && latest !== previous.messageId);
    const sentMessageArrived = hasNewLatest && pendingSendScroll.current && latestSenderId === user?.uid;
    // The optimistic outbox item and its Firestore message share an ID. When Firestore
    // acknowledges the write, the outbox row is replaced in place, so latest's ID does not
    // change and the old effect missed the final layout (often leaving a gap below the chat).
    const confirmedSentMessageAtLatest = pendingSendScroll.current
      && latestSenderId === user?.uid
      && visibleMessages.at(-1)?.id === latest
      && !visibleMessages.at(-1)?.pendingSync;
    const shouldScroll = conversationChanged
      || sentMessageArrived
      || confirmedSentMessageAtLatest
      || (hasNewLatest && shouldFollowLatest.current);
    if (shouldScroll && messageListRef.current) {
      const list = messageListRef.current;
      shouldFollowLatest.current = true;
      cancelMessageListAutoScroll(messageScrollFrame);
      messageScrollFrame.current = requestAnimationFrame(() => {
        messageScrollFrame.current = null;
        if (messageListRef.current === list) scrollMessageListToLatest(list, messageScrollFrame);
      });
    }
    if (confirmedSentMessageAtLatest) pendingSendScroll.current = false;
    lastRenderedMessage.current = { conversationId: selected.id, messageId: latest };
  }, [selected?.id, messagesConversationId, messageLoading, visibleMessages, timelineItems, conversationUploadJobs, displayedOutbox, user?.uid]);

  useEffect(() => {
    if (!user || !selected || !selected.memberIds.includes(user.uid)
      || messagesConversationId !== selected.id || messageLoading
      || !selected.lastMessageId
      || (!messages.some((message) => message.id === selected.lastMessageId) && selected.lastMessageText !== "Message deleted")) return;

    const ownReceipt = readReceipts[user.uid];
    const ownReadMs = ownReceipt?.lastReadAt && typeof ownReceipt.lastReadAt.toMillis === "function"
      ? ownReceipt.lastReadAt.toMillis()
      : 0;
    const latestIncomingMedia = mediaMessages.reduce<MediaMessage | null>((latest, item) => {
      if (
        item.senderId === user.uid
        || item.status === "uploading"
        || item.status === "deleted_by_sender"
        || item.status === "aborted"
        || !item.createdAt
      ) {
        return latest;
      }
      const itemMs = item.createdAt.toMillis?.() ?? 0;
      const latestMs = latest?.createdAt?.toMillis?.() ?? 0;
      return itemMs > latestMs ? item : latest;
    }, null);
    const latestIncomingMediaMs = latestIncomingMedia?.createdAt?.toMillis?.() ?? 0;
    const needsTextMark = memberStates[selected.id]?.lastReadMessageId !== selected.lastMessageId;
    const needsMediaTimestampRefresh = Boolean(latestIncomingMedia && latestIncomingMediaMs > ownReadMs);

    if (!needsTextMark && !needsMediaTimestampRefresh) return;

    const markVisibleRead = () => {
      if (document.visibilityState !== "visible") return;
      void markReadOnce(selected.id, user.uid, selected.lastMessageId!, {
        refreshTimestamp: needsMediaTimestampRefresh,
        marker: needsMediaTimestampRefresh
          ? `${selected.lastMessageId}:${latestIncomingMedia?.mediaId}`
          : selected.lastMessageId!,
      }).catch((caught) => {
        if (import.meta.env.DEV) console.error("[cadux] conversation read-state update failed", caught);
      });
    };

    markVisibleRead();
    document.addEventListener("visibilitychange", markVisibleRead);
    return () => document.removeEventListener("visibilitychange", markVisibleRead);
  }, [user?.uid, selected?.id, selected?.lastMessageId, selected?.lastMessageText, messagesConversationId, messageLoading, memberStates, messages, mediaMessages, readReceipts]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = (event: Event) => {
      if (event.type === "keydown" && (event as KeyboardEvent).key === "Escape") setContextMenu(null);
      if (event.type === "pointerdown" && !(event.target instanceof Element && event.target.closest(".message-context-menu"))) setContextMenu(null);
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", close);
    return () => { document.removeEventListener("keydown", close); document.removeEventListener("pointerdown", close); };
  }, [contextMenu]);

  useEffect(() => {
    if (!emojiPickerOpen) return;
    const close = (event: Event) => {
      if (event.type === "keydown" && (event as KeyboardEvent).key === "Escape") setEmojiPickerOpen(false);
      if (event.type === "pointerdown" && !emojiWrapRef.current?.contains(event.target as Node)) setEmojiPickerOpen(false);
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", close);
    return () => { document.removeEventListener("keydown", close); document.removeEventListener("pointerdown", close); };
  }, [emojiPickerOpen]);

  useEffect(() => {
    if (!replyTarget) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !emojiPickerOpen && !contextMenu) {
        setReplyTarget(null);
      }
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [replyTarget, emojiPickerOpen, contextMenu]);

  useEffect(() => {
    const onKeyboardOpened = () => {
      if (shouldFollowLatest.current && messageListRef.current) {
        requestAnimationFrame(() => {
          if (messageListRef.current) scrollMessageListToLatest(messageListRef.current, messageScrollFrame);
        });
      }
    };
    window.addEventListener("cadux:keyboard-opened", onKeyboardOpened);
    return () => {
      window.removeEventListener("cadux:keyboard-opened", onKeyboardOpened);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!conversationId || !selectedId) return;
    const focusIfRequested = (requestedConversationId?: unknown) => {
      const targetId = typeof requestedConversationId === "string" && requestedConversationId.trim()
        ? requestedConversationId.trim()
        : (typeof window !== "undefined" ? window.__caduxFocusComposerChatId?.trim() ?? "" : "");
      if (!targetId || targetId !== conversationId || !composerRef.current) return;
      if (typeof window !== "undefined" && window.__caduxFocusComposerChatId === targetId) {
        delete window.__caduxFocusComposerChatId;
      }
      composerRef.current.focus({ preventScroll: true });
      composerFocusedRef.current = true;
    };
    focusIfRequested();
    const onFocusComposer = (event: Event) => {
      const custom = event as CustomEvent;
      focusIfRequested(custom.detail);
    };
    window.addEventListener("cadux:focus-composer", onFocusComposer);
    return () => window.removeEventListener("cadux:focus-composer", onFocusComposer);
  }, [conversationId, selectedId]);

  useEffect(() => {
    if (detailsWasOpen.current && !detailsDrawerOpen && !inlineDetailsViewport) detailsButtonRef.current?.focus();
    detailsWasOpen.current = detailsDrawerOpen;
  }, [detailsDrawerOpen, inlineDetailsViewport]);

  useEffect(() => {
    if (!actionToast) return;
    const timer = window.setTimeout(() => setActionToast(""), 1800);
    return () => window.clearTimeout(timer);
  }, [actionToast]);

  useEffect(() => {
    if (!selectedId || selectedDisappearingSeconds === 0) return;
    const interval = window.setInterval(() => {
      const now = Date.now();
      setMessageQueryResults((current) => current.filter((message) => message.neverExpires || (message.expiresAt?.toMillis() ?? 0) > now));
    }, 5000);
    return () => window.clearInterval(interval);
  }, [selectedId, selectedDisappearingSeconds]);

  function syncComposerHeight(field: HTMLTextAreaElement | null) {
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(132, Math.max(34, field.scrollHeight))}px`;
  }

  function senderDisplayName(senderId: string): string {
    if (senderId === user?.uid) return "You";
    if (senderId === "deleted-account") return "Deleted Account";
    return nicknames[senderId]
      || (profiles[senderId]?.username ? `@${profiles[senderId].username}` : profiles[senderId]?.displayName ?? peerNames[0] ?? "Cadux member");
  }

  function startReply(message: ChatMessage) {
    if (message.kind === "system") return;
    const senderName = senderDisplayName(message.senderId);
    setReplyTarget({
      messageId: message.id,
      senderId: message.senderId,
      senderName,
      textPreview: message.text.trim().slice(0, 140),
    });
    setContextMenu(null);
    const field = composerRef.current;
    if (field) {
      field.focus({ preventScroll: true });
      composerFocusedRef.current = true;
    }
  }

  function jumpToOriginalMessage(parentId: string) {
    const targetElement = document.getElementById(`msg-${parentId}`);
    if (!targetElement) {
      setActionToast("Original message is unavailable");
      return;
    }
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    targetElement.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "center" });
    setHighlightedMessageId(parentId);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedMessageId(null), 1600);
  }

  function resolveReplyQuote(message: ChatMessage): ResolvedReplyQuote | null {
    const parentId = message.parentMessageId;
    if (!parentId) return null;
    if (hiddenMessageIds.has(parentId)) {
      return {
        parentId,
        senderName: "Hidden message",
        preview: "Removed from your view",
        unavailable: true,
      };
    }
    const parent = messageById.get(parentId);
    if (parent) {
      return {
        parentId,
        senderName: senderDisplayName(parent.senderId),
        preview: parent.text.trim().slice(0, 140),
        unavailable: false,
      };
    }
    if (messages.length < 100) {
      return {
        parentId,
        senderName: message.replyTo?.senderName || "Member",
        preview: "Original message was deleted",
        unavailable: true,
      };
    }
    return {
      parentId,
      senderName: message.replyTo?.senderName || "Member",
      preview: message.replyTo?.textPreview || "Earlier message",
      unavailable: true,
    };
  }

  function dispatchOutboxSend(item: OutboxMessage, isRetry: boolean, disappearingSeconds?: number) {
    pendingSendScroll.current = true;
    enqueueOutboxSend({
      item,
      isRetry,
      disappearingAfterSeconds: disappearingSeconds,
      sendFn: sendMessage,
      formatError: (caught) => errorText(caught, "Message could not be sent."),
      onSuccess: () => {
        setMessageError("");
      },
      onFailure: (reason) => {
        pendingSendScroll.current = false;
        setMessageError(reason);
      },
    });
  }

  function retryOutboxMessage(item: OutboxMessage) {
    if (item.status === "sending") return;
    setMessageError("");
    const retried: OutboxMessage = { ...item, status: "sending", errorMessage: undefined };
    const disappearingSeconds = selected?.id === item.conversationId ? selected.disappearingAfterSeconds : undefined;
    dispatchOutboxSend(retried, true, disappearingSeconds);
  }

  function dismissOutboxMessage(messageId: string) {
    setMessageError("");
    if (user?.uid) removeOutboxMessage(user.uid, messageId);
  }

  function stageWebFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (!files.length) return;
    if (selected && selected.disappearingAfterSeconds > 0) {
      setMessageError("Media cannot be sent while disappearing messages are enabled.");
      return;
    }
    const nextItems: typeof stagedAttachments = [];
    for (const file of files) {
      const check = validateClientMediaFile({ name: file.name, type: file.type, size: file.size });
      if (!check.ok) {
        setMessageError(check.error);
        continue;
      }
      const objectUrl = check.category === "image" || check.category === "video"
        ? URL.createObjectURL(file)
        : undefined;
      nextItems.push({
        id: `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        input: {
          file,
          fileName: file.name,
          mimeType: check.mimeType,
          sizeBytes: file.size,
        },
        mediaCategory: check.category,
        previewUrl: objectUrl,
        objectUrlToRevoke: objectUrl,
      });
    }
    if (nextItems.length) {
      setMessageError("");
      setStagedAttachments((current) => [...current, ...nextItems].slice(0, 6));
      composerRef.current?.focus({ preventScroll: true });
    }
  }

  async function handleChooseMediaCategory(category: "all" | "image" | "video" | "audio" | "document") {
    setAttachMenuOpen(false);
    if (selected && selected.disappearingAfterSeconds > 0) {
      setMessageError("Media cannot be sent while disappearing messages are enabled.");
      return;
    }
    if (isAndroidNative()) {
      try {
        const picked = await pickAndroidMedia(category);
        if (!picked || picked.cancelled || !picked.tempKey) return;
        const sizeBytes = picked.sizeBytes ?? 0;
        const fileName = picked.fileName || "attachment.bin";
        const check = validateClientMediaFile({
          name: fileName,
          type: picked.mimeType || "application/octet-stream",
          size: sizeBytes,
        });
        if (!check.ok) {
          setMessageError(check.error);
          return;
        }
        setMessageError("");
        setStagedAttachments((current) => [
          ...current,
          {
            id: `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            input: {
              fileName,
              mimeType: check.mimeType,
              sizeBytes,
              sha256: picked.sha256,
              width: picked.width ?? null,
              height: picked.height ?? null,
              durationMs: picked.durationMs ?? null,
              androidTempKey: picked.tempKey,
              androidPreviewPath: picked.filePath,
            },
            mediaCategory: inferMediaCategoryFromMime(check.mimeType, fileName),
            previewUrl: picked.filePath ? convertAndroidFileSrc(picked.filePath) : undefined,
          },
        ].slice(0, 6));
      } catch (caught) {
        setMessageError(errorText(caught, "Could not select media."));
      }
      return;
    }

    const input = fileInputRef.current;
    if (!input) return;
    if (category === "image") input.accept = "image/*";
    else if (category === "video") input.accept = "video/*";
    else if (category === "audio") input.accept = "audio/*";
    else if (category === "document") input.accept = ".pdf,.txt,.csv,.json,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,application/pdf,text/plain";
    else input.accept = "image/*,video/*,audio/*,.pdf,.txt,.csv,.json,.zip,.doc,.docx";
    input.value = "";
    input.click();
  }

  function removeStagedAttachment(id: string) {
    setStagedAttachments((current) => {
      const target = current.find((item) => item.id === id);
      if (target?.objectUrlToRevoke) URL.revokeObjectURL(target.objectUrlToRevoke);
      return current.filter((item) => item.id !== id);
    });
  }

  function handleThreadDragOver(event: DragEvent<HTMLDivElement>) {
    if (!selected || chatAccessRestricted) return;
    if (Array.from(event.dataTransfer.types).includes("Files")) {
      event.preventDefault();
      setIsDragOverThread(true);
    }
  }

  function handleThreadDrop(event: DragEvent<HTMLDivElement>) {
    setIsDragOverThread(false);
    if (!selected || chatAccessRestricted) return;
    const files = event.dataTransfer.files;
    if (files?.length) {
      event.preventDefault();
      stageWebFiles(files);
    }
  }

  async function handleDeleteMediaItem(media: MediaMessage) {
    if (!user || !selected || media.senderId !== user.uid) return;
    if (!window.confirm("Delete this media for everyone in the conversation?")) return;
    try {
      await deleteMediaForEveryone({ user, conversationId: media.conversationId, mediaId: media.mediaId });
      await deleteLocalMediaEntry(user.uid, media.conversationId, media.mediaId);
      setActionToast("Media deleted for everyone");
    } catch (caught) {
      setMessageError(errorText(caught, "Media could not be deleted."));
    }
  }

  function send(event?: FormEvent<HTMLFormElement>, forceKeepFocus = false) {
    event?.preventDefault();
    if (!user || !conversationId) return;
    if (stagedAttachments.length > 0) {
      if (selected && selected.disappearingAfterSeconds > 0) {
        setMessageError("Media cannot be sent while disappearing messages are enabled.");
        return;
      }
      if (!resolveMediaWorkerBaseUrl()) {
        setMessageError("Media upload service URL is not configured for this environment.");
        return;
      }
      const captionText = draft.trim();
      const pendingBatch = stagedAttachments;
      setStagedAttachments([]);
      setDraft("");
      setAttachMenuOpen(false);
      setMessageError("");
      if (composerRef.current) composerRef.current.style.height = "";
      pendingSendScroll.current = true;
      pendingBatch.forEach((item, index) => {
        if (item.objectUrlToRevoke) URL.revokeObjectURL(item.objectUrlToRevoke);
        enqueueMediaUpload({
          user,
          conversationId,
          input: {
            ...item.input,
            caption: index === 0 && captionText ? captionText : undefined,
          },
        });
      });
      return;
    }
    if (!draft.trim()) return;
    const submittedText = draft.trim();
    const submittedReply = replyTarget;
    const targetConversationId = conversationId;
    const targetUserId = user.uid;
    const targetDisappearing = selected?.disappearingAfterSeconds;
    const unreadLastMessageId = selected?.lastMessageId
      && messages.some((message) => message.id === selected.lastMessageId)
      && memberStates[selected.id]?.lastReadMessageId !== selected.lastMessageId
      ? selected.lastMessageId
      : null;

    if (selected && selected.disappearingAfterSeconds > 0) {
      setMessageError("Disappearing messages cannot be sent until the secure expiry-aware message reader is deployed.");
      return;
    }

    const keepFocus = forceKeepFocus
      || preserveFocusOnSendRef.current
      || composerFocusedRef.current
      || document.activeElement === composerRef.current;
    preserveFocusOnSendRef.current = false;

    const messageId = createClientMessageId();
    const queuedItem: OutboxMessage = {
      messageId,
      conversationId: targetConversationId,
      senderId: targetUserId,
      text: submittedText,
      replyTo: submittedReply,
      createdAtMs: Date.now(),
      status: "sending",
    };

    // Clear composer immediately without discarding delivery tracking; outbox preserves failures/retries.
    setMessageError("");
    setDraft("");
    setReplyTarget(null);
    if (composerRef.current) {
      composerRef.current.style.height = "";
      if (keepFocus) {
        composerRef.current.focus({ preventScroll: true });
        composerFocusedRef.current = true;
      }
    }

    if (unreadLastMessageId) {
      void markReadOnce(targetConversationId, targetUserId, unreadLastMessageId).catch((caught) => {
        if (import.meta.env.DEV) console.error("[cadux] could not mark messages read before sending", caught);
      });
    }
    dispatchOutboxSend(queuedItem, false, targetDisappearing);
  }

  function insertEmoji(emoji: string) {
    const field = composerRef.current;
    if (!field) {
      setDraft((current) => `${current}${emoji}`);
      setEmojiPickerOpen(false);
      return;
    }
    const start = field.selectionStart ?? draft.length;
    const end = field.selectionEnd ?? draft.length;
    const next = `${draft.slice(0, start)}${emoji}${draft.slice(end)}`;
    setDraft(next);
    setEmojiPickerOpen(false);
    requestAnimationFrame(() => {
      field.focus({ preventScroll: true });
      composerFocusedRef.current = true;
      const caret = start + emoji.length;
      field.setSelectionRange(caret, caret);
      syncComposerHeight(field);
    });
  }

  function goToConversation(id: string) { navigate(`${ROUTES.chat}/${id}`); }

  function openMessageMenu(message: ChatMessage, rect: DOMRect) {
    const width = 210;
    const height = message.senderId === user?.uid ? 146 : 98;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, message.senderId === user?.uid ? rect.right - width : rect.left));
    const top = rect.bottom + height + 8 <= window.innerHeight ? rect.bottom + 6 : Math.max(8, rect.top - height - 6);
    try { navigator.vibrate?.(8); } catch { /* Haptics are optional and must never block an action. */ }
    setContextMenu({ message, left, top, own: message.senderId === user?.uid });
  }

  async function copyMessage(message: ChatMessage) {
    try {
      if (navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(message.text); }
        catch { await fallbackCopy(message.text); }
      } else {
        await fallbackCopy(message.text);
      }
      try { navigator.vibrate?.(8); } catch { /* Haptics are optional. */ }
      setActionToast("Copied"); setContextMenu(null);
    } catch (caught) { setMessageError(errorText(caught, "Message could not be copied.")); setContextMenu(null); }
  }

  function fallbackCopy(value: string) {
        const temporary = document.createElement("textarea");
        temporary.value = value; temporary.style.position = "fixed"; temporary.style.opacity = "0";
        document.body.appendChild(temporary); temporary.select();
        const copied = document.execCommand("copy"); temporary.remove();
        if (!copied) throw new Error("Copy is unavailable in this browser.");
  }

  async function hideSelectedMessage(message: ChatMessage) {
    if (!user || !selected) return;
    try { await hideMessageForMe(selected.id, user.uid, message.id); try { navigator.vibrate?.(8); } catch { /* Haptics are optional. */ } setActionToast("Message removed from your view"); }
    catch (caught) { setMessageError(errorText(caught, "Message could not be hidden.")); }
    finally { setContextMenu(null); }
  }

  async function deleteSelectedMessage(message: ChatMessage) {
    if (!selected || message.senderId !== user?.uid) return;
    if (!window.confirm("Delete this message for everyone in the conversation?")) return;
    try { await deleteMessage(selected.id, message.id); try { navigator.vibrate?.(12); } catch { /* Haptics are optional. */ } setActionToast("Message deleted for everyone"); }
    catch (caught) { setMessageError(errorText(caught, "Message could not be deleted.")); }
    finally { setContextMenu(null); }
  }

  async function saveNickname(memberId: string, value: string) {
    if (!user || !selected) return;
    await saveConversationNickname(selected.id, user.uid, memberId, value);
  }

  async function removeNickname(memberId: string) {
    if (!user || !selected) return;
    await removeConversationNickname(selected.id, user.uid, memberId);
  }

  function toggleDetailsPanel() {
    if (inlineDetailsViewport) setDetailsDesktopOpen((value) => !value);
    else setDetailsDrawerOpen((value) => !value);
  }

  function openThreadSearch() {
    setThreadSearchOpen(true);
    setHeaderNotice("");
    requestAnimationFrame(() => threadSearchInputRef.current?.focus());
  }

  async function handleSaveNote(text: string, color: NoteColorId) {
    if (!user) throw new Error("Sign in to share a note.");
    await publishNote(user.uid, text, color, noteConnections);
  }

  async function handleDeleteNote() {
    if (!user) throw new Error("Sign in to delete your note.");
    await deleteNote(user.uid);
  }

  async function handleLockChat(id: string) {
    if (!user) throw new Error("Sign in to lock this chat.");
    setChatAccessError("");
    setChatLockDialog({ conversationId: id, mode: "create", legacyLocked: false });
  }

  async function handleDeleteChat(id: string) {
    if (!user) throw new Error("Sign in to delete this chat.");
    await deleteConversationForUser(id, user.uid);
  }

  async function handleUnlockChat(id: string) {
    if (!user) throw new Error("Sign in to unlock this chat.");
    setChatAccessError("");
    const state = memberStates[id];
    setChatLockDialog({
      conversationId: id,
      mode: state?.lockSalt && state.lockVerifier ? "unlock" : "create",
      legacyLocked: !state?.lockSalt || !state.lockVerifier,
    });
  }

  async function handleRemoveChatLock(id: string) {
    if (!user) throw new Error("Sign in to remove a chat lock.");
    setChatAccessError("");
    const state = memberStates[id];
    if (!state?.lockSalt || !state.lockVerifier) {
      await reauthenticateWithGoogle(user);
      await removeConversationLock(id, user.uid);
      return;
    }
    setChatLockDialog({
      conversationId: id,
      mode: "remove",
      legacyLocked: false,
    });
  }

  async function submitChatLockPassword(password: string, confirmation: string) {
    if (!user || !chatLockDialog) throw new Error("Your account is no longer available.");
    const { conversationId: id, mode } = chatLockDialog;
    if (mode === "create") {
      if (password !== confirmation) throw new Error("The passwords do not match.");
      const credential = await createChatLockCredential(password);
      await saveConversationLockCredential(id, user.uid, credential);
      setChatLockDialog(null);
      setChatAccessError("");
      if (chatLockDialog.legacyLocked) {
        setAuthenticatedUnlockId(id);
        if (conversationId !== id) navigate(`${ROUTES.chat}/${id}`);
      }
      return;
    }

    const state = memberStates[id];
    if (!state?.lockSalt || !state.lockVerifier) throw new Error("This chat has no valid password yet.");
    const valid = await verifyChatLockPassword(user.uid, id, password, {
      salt: state.lockSalt,
      verifier: state.lockVerifier,
    });
    if (!valid) throw new Error("Incorrect chat password.");
    if (mode === "remove") await removeConversationLock(id, user.uid);
    setAuthenticatedUnlockId(id);
    setChatLockDialog(null);
    setChatAccessError("");
    if (conversationId !== id) navigate(`${ROUTES.chat}/${id}`);
  }

  async function handleRestoreChat(id: string) {
    if (!user) return;
    setChatAccessError("");
    try {
      await restoreConversationForUser(id, user.uid);
    } catch (caught) {
      setChatAccessError(errorText(caught, "Could not restore this chat to your account."));
    }
  }

  useEffect(() => {
    setSelectedChatTheme(user && conversationId ? loadConversationChatTheme(user.uid, conversationId) : "default");
  }, [user?.uid, conversationId]);

  const handleChangeChatTheme = (nextTheme: ChatThemeId) => {
    setSelectedChatTheme(nextTheme);
    if (user && conversationId) {
      saveConversationChatTheme(user.uid, conversationId, nextTheme);
    }
  };

  const activeChatThemeId: ChatThemeId = selected ? selectedChatTheme : "default";
  const activeChatThemeStyle = useMemo(
    () => getChatThemeCssVars(activeChatThemeId, appTheme),
    [activeChatThemeId, appTheme],
  );

  const title = selected && user ? conversationTitle(selected, user.uid, profileNames, nicknames) : "Choose a conversation";
  const peerUid = selected?.kind === "direct" ? selected.memberIds.find((id) => id !== user?.uid) : undefined;
  const peerUsername = peerUid ? profileNames[peerUid] : undefined;
  const chatSubtitle = selected
    ? selected.kind === "group"
      ? `${selected.memberIds.length} active ${selected.memberIds.length === 1 ? "member" : "members"}`
      : peerUsername && title !== peerUsername
        ? `${peerUsername} · Direct conversation`
        : "Direct conversation"
    : "";
  const peerNames = selected?.memberIds.map((id) => profiles[id]?.username ? `@${profiles[id].username}` : profiles[id]?.displayName ?? (id === user?.uid ? "You" : "Cadux member")) ?? [];
  const currentProfile = user ? profiles[user.uid] : undefined;
  const detailsProfileNames = Object.fromEntries([[user?.uid ?? "", currentProfile?.username ? `@${currentProfile.username}` : user?.displayName ?? "You"], ...Object.entries(profileNames)]);

  return (
    <div className={`chat-workspace${sidebarCollapsed ? " is-sidebar-collapsed" : ""}`}>
      {user && (
        <ConversationSidebar
          conversations={conversations}
          profiles={profiles}
          profileNames={profileNames}
          profileAvatars={profileAvatars}
          memberStates={memberStates}
          notePeers={notePeers}
          notesByUser={notesByUser}
          notesError={notesError}
          onSaveNote={handleSaveNote}
          onDeleteNote={handleDeleteNote}
          onLockChat={handleLockChat}
          onDeleteChat={handleDeleteChat}
          onUnlockChat={handleUnlockChat}
          onRemoveLock={handleRemoveChatLock}
          profileAvatar={currentProfile?.profileAvatar ?? "🙂"}
          userId={user.uid}
          selectedId={conversationId}
          onCreated={goToConversation}
          collapsed={sidebarCollapsed}
          onToggle={() => setSidebarCollapsed((value) => !value)}
        />
      )}
      <section
        className={`chat-panel${conversationId ? " has-selection" : ""}${activeChatThemeId !== "default" ? " has-custom-glass-theme" : ""}`}
        aria-label="Conversation"
        data-chat-theme={activeChatThemeId}
        style={activeChatThemeStyle}
      >
        <button className="chat-sidebar-reopen" type="button" onClick={() => setSidebarCollapsed(false)} aria-label="Show conversations" title="Show conversations"><Icon name="sidebar" /></button>
        {selected ? <>
          <header className="chat-header">
            <button className="back-to-conversations" type="button" onClick={() => navigate(ROUTES.chat)} aria-label="Back to conversations"><Icon name="arrow-left" /></button>
            <AvatarBadge
              className={`chat-header-avatar${selected.kind === "group" ? " is-group" : ""}`}
              profile={conversationAvatarProfile(selected, user?.uid ?? "", profiles)}
              emoji={conversationAvatar(selected, user?.uid ?? "", profileAvatars)}
              groupLabel={selected.kind === "group" ? conversationAvatar(selected, user?.uid ?? "", profileAvatars) : undefined}
            />
            <div className="chat-header-copy"><h1>{title}</h1><p>{chatSubtitle}</p></div>
            <div className="chat-header-actions">
              {!chatAccessRestricted && <>
              <button
                className="icon-button"
                type="button"
                onClick={() => {
                  if (!selected) return;
                  if (selected.kind !== "direct") {
                    setHeaderNotice("Voice calling is currently available for one-to-one direct conversations.");
                    return;
                  }
                  const peerId = selected.memberIds.find((id) => id !== user?.uid);
                  if (!peerId) return;
                  setHeaderNotice("");
                  void startCall({
                    conversationId: selected.id,
                    peerId,
                    peerName: title,
                    peerProfile: profiles[peerId] ?? null,
                    callType: "audio",
                  });
                }}
                aria-label="Voice call"
                title="Voice call"
              >
                <Icon name="phone" />
              </button>
              <button
                className="icon-button"
                type="button"
                onClick={() => {
                  if (!selected) return;
                  if (selected.kind !== "direct") {
                    setHeaderNotice("Video calling is currently available for one-to-one direct conversations.");
                    return;
                  }
                  const peerId = selected.memberIds.find((id) => id !== user?.uid);
                  if (!peerId) return;
                  setHeaderNotice("");
                  void startCall({
                    conversationId: selected.id,
                    peerId,
                    peerName: title,
                    peerProfile: profiles[peerId] ?? null,
                    callType: "video",
                  });
                }}
                aria-label="Video call"
                title="Video call"
              >
                <Icon name="video" />
              </button>
              <button className={`icon-button${threadSearchOpen ? " is-active" : ""}`} type="button" onClick={() => { if (threadSearchOpen) { setThreadSearchOpen(false); setThreadSearch(""); } else { openThreadSearch(); } }} aria-label="Search messages" title="Search messages" aria-pressed={threadSearchOpen}><Icon name="search" /></button>
              <button ref={detailsButtonRef} className={`icon-button details-open-button${showInlineDetails || showDrawerDetails ? " is-active" : ""}`} type="button" onClick={toggleDetailsPanel} aria-label="Conversation details" title="Conversation details" aria-pressed={showInlineDetails || showDrawerDetails}><Icon name="info" /></button>
              </>}
            </div>
          </header>
          {headerNotice && (
            <div className="chat-header-banner" role="status">
              <span>{headerNotice}</span>
              <button type="button" className="icon-button" onClick={() => setHeaderNotice("")} aria-label="Dismiss notice"><Icon name="close" /></button>
            </div>
          )}
          {!chatAccessRestricted && threadSearchOpen && (
            <div className="chat-thread-search" role="search" aria-label="Search in conversation">
              <Icon name="search" />
              <input ref={threadSearchInputRef} value={threadSearch} onChange={(event) => setThreadSearch(event.target.value)} placeholder="Search messages in this conversation…" aria-label="Search messages in this conversation" />
              {threadSearch && <span className="chat-thread-search-count">{displayedMessages.length} {displayedMessages.length === 1 ? "match" : "matches"}</span>}
              <button type="button" className="icon-button" onClick={() => { setThreadSearch(""); setThreadSearchOpen(false); }} aria-label="Close message search"><Icon name="close" /></button>
            </div>
          )}
          {!selectedViewState?.loaded ? (
            <div className="chat-access-state"><CaduxLoader label="Checking chat access" /></div>
          ) : selectedViewState.deletedAt !== null ? (
            <div className="chat-access-state">
              <span className="empty-chat-icon"><Icon name="message" /></span>
              <h2>This chat is hidden from your account.</h2>
              <p>Restoring it only changes your account; it will not affect the other participant.</p>
              <button className="btn btn--primary" type="button" onClick={() => void handleRestoreChat(selected.id)}>Restore chat</button>
              {chatAccessError && <p className="form-error" role="alert">{chatAccessError}</p>}
            </div>
          ) : selectedViewState.locked && authenticatedUnlockId !== selected.id ? (
            <div className="chat-access-state">
              <span className="empty-chat-icon"><Icon name="info" /></span>
              <h2>Chat locked</h2>
              <p>Enter this chat’s separate password to open it.</p>
              <button className="btn btn--primary" type="button" onClick={() => void handleUnlockChat(selected.id).catch((caught) => setChatAccessError(errorText(caught, "Authentication failed.")))}>Unlock Chat</button>
              {chatAccessError && <p className="form-error" role="alert">{chatAccessError}</p>}
            </div>
          ) : <>
          <div className={`chat-content-grid${showInlineDetails ? " is-details-open" : ""}`}>
            <div
              className={`chat-thread${isDragOverThread ? " is-drag-over" : ""}`}
              onDragOver={handleThreadDragOver}
              onDragLeave={() => setIsDragOverThread(false)}
              onDrop={handleThreadDrop}
            >
              <div ref={messageListRef} className="message-list" role="log" aria-label={`Messages in ${title}`} aria-live="polite" aria-relevant="additions text" onScroll={(event) => {
                const list = event.currentTarget;
                const previousTop = lastMessageScrollTop.current;
                const distanceFromLatest = list.scrollHeight - list.scrollTop - list.clientHeight;
                if (messageScrollFrame.current !== null) shouldFollowLatest.current = true;
                else if (list.scrollTop < previousTop - 1) shouldFollowLatest.current = false;
                else if (list.scrollTop > previousTop + 1 && distanceFromLatest <= 96) shouldFollowLatest.current = true;
                else if (distanceFromLatest > 96) shouldFollowLatest.current = false;
                lastMessageScrollTop.current = list.scrollTop;
              }} onWheel={(event) => {
                const list = event.currentTarget;
                cancelMessageListAutoScroll(messageScrollFrame);
                if (event.deltaY < 0 || list.scrollHeight - list.scrollTop - list.clientHeight > 96) shouldFollowLatest.current = false;
              }} onTouchMove={(event) => {
                const list = event.currentTarget;
                cancelMessageListAutoScroll(messageScrollFrame);
                if (list.scrollHeight - list.scrollTop - list.clientHeight > 96) shouldFollowLatest.current = false;
              }}>
                {messageLoading && <CaduxLoader label="Loading messages" />}
                {!messageLoading && archivedOnlyMessages.length > 0 && visibleMessages.length > 0 && (
                  <div className="chat-archive-banner" role="region" aria-label="Archived Google Drive history">
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => setShowArchivedHistory((prev) => !prev)}
                    >
                      {showArchivedHistory
                        ? "Hide archived Google Drive messages"
                        : `Load ${archivedOnlyMessages.length} archived ${archivedOnlyMessages.length === 1 ? "message" : "messages"} from Google Drive`}
                    </button>
                  </div>
                )}
                {!messageLoading && !timelineItems.length && !conversationUploadJobs.length && !displayedOutbox.length && (
                  <div className="chat-empty">
                    <span className="empty-chat-icon"><Icon name="message" /></span>
                    <h2>{threadSearch.trim() ? "No matching messages." : "Start your conversation."}</h2>
                    <p>{threadSearch.trim() ? "Try another search term or clear the filter." : "Messages and attachments are synced for conversation members."}</p>
                  </div>
                )}
                {timelineItems.map((item, index) => {
                  const previous = timelineItems[index - 1];
                  const next = timelineItems[index + 1];
                  const day = formatDayLabel(item.createdAt);
                  const prevDay = previous ? formatDayLabel(previous.createdAt) : null;
                  const nextDay = next ? formatDayLabel(next.createdAt) : null;
                  const showDay = !previous || day.key !== prevDay?.key;
                  const grouped = Boolean(
                    !showDay
                    && previous
                    && previous.senderId === item.senderId
                    && !(previous.kind === "text" && previous.message.kind === "system")
                    && !(item.kind === "text" && item.message.kind === "system"),
                  );
                  const senderId = item.senderId;
                  const own = senderId === user?.uid;
                  const senderName = senderId === "deleted-account"
                    ? "Deleted Account"
                    : nicknames[senderId] || (profiles[senderId]?.username ? `@${profiles[senderId].username}` : profiles[senderId]?.displayName ?? archivedSenderNames[senderId] ?? peerNames[0] ?? "Cadux member");

                  if (item.kind === "media") {
                    const m = item.media;
                    const localKey = `${user?.uid ?? ""}:${m.conversationId}:${m.mediaId}`;
                    const dlKey = localKey;
                    const dlJob = downloadJobs.find((j) => j.key === dlKey) ?? null;
                    return (
                      <div key={item.tieId} className="message-group-item">
                        {showDay && <div className="thread-day"><span>{day.label}</span></div>}
                        <MediaMessageRow
                          media={m}
                          own={own}
                          seen={own ? isMediaSeenByPeer(m) : false}
                          senderName={senderName}
                          senderAvatar={profiles[senderId]?.profileAvatar ?? "🙂"}
                          senderProfile={profiles[senderId] ?? null}
                          grouped={grouped}
                          localEntry={localMediaByKey[localKey] ?? null}
                          downloadJob={dlJob}
                          clockLabel={formatClock(m.createdAt)}
                          isoTimestamp={m.createdAt?.toDate?.().toISOString()}
                          onDownload={async (target) => {
                            if (!user) return;
                            try {
                              await enqueueMediaDownload({ user, media: target });
                              setActionToast("Downloaded");
                            } catch (caught) {
                              const errMsg = errorText(caught, "Download failed.");
                              setMessageError(errMsg);
                              setActionToast(errMsg);
                            }
                          }}
                          onOpenLightbox={(entry, media) => setLightboxState({ entry, media })}
                          onSaveOrOpen={async (entry, mode) => {
                            try {
                              await saveOrOpenDownloadedMedia({
                                ...entry,
                                openExternally: mode === "open",
                              });
                              if (mode === "save") setActionToast("Saved to device");
                            } catch (caught) {
                              const errMsg = errorText(caught, "Could not open or save file.");
                              setMessageError(errMsg);
                              setActionToast(errMsg);
                              throw caught;
                            }
                          }}
                          onDeleteForEveryone={(target) => void handleDeleteMediaItem(target)}
                        />
                      </div>
                    );
                  }

                  const message = item.message;
                  const isLastInGroup = !next || next.kind !== "text" || next.message.kind === "system" || next.senderId !== message.senderId || nextDay?.key !== day.key;
                  const seen = own ? isMessageSeenByPeer(message) : false;
                  return (
                    <div key={item.tieId} className="message-group-item">
                      {showDay && <div className="thread-day"><span>{day.label}</span></div>}
                      <MessageRow
                        message={message}
                        own={own}
                        seen={seen}
                        showTrailingStatus={isLastInGroup}
                        senderName={senderName}
                        senderAvatar={senderId === "deleted-account" ? "⚪" : profiles[senderId]?.profileAvatar ?? "🙂"}
                        senderProfile={senderId === "deleted-account" ? null : profiles[senderId] ?? null}
                        grouped={grouped}
                        highlighted={highlightedMessageId === message.id}
                        replyQuote={resolveReplyQuote(message)}
                        onReply={startReply}
                        onJumpToMessage={jumpToOriginalMessage}
                        onContext={openMessageMenu}
                      />
                    </div>
                  );
                })}
                {conversationUploadJobs.map((job) => (
                  <div key={`upload-${job.localId}`} className="message-group-item">
                    <MediaUploadRow
                      job={job}
                      grouped={false}
                      onCancel={(localId) => cancelMediaUpload(localId)}
                      onRetry={(localId) => retryMediaUpload(localId)}
                      onDismiss={(localId) => dismissMediaUpload(localId)}
                    />
                  </div>
                ))}
                {displayedOutbox.map((item) => (
                  <div key={`outbox-${item.messageId}`} className="message-group-item">
                    <article id={`msg-${item.messageId}`} className={`message-row is-own is-outbox${item.status === "failed" ? " is-failed" : ""}`}>
                      <div className="message-row-body">
                        <div className="message-meta">
                          <strong>You</strong>
                          <time>{item.status === "failed" ? "Failed" : item.status === "confirmed" ? "Sent" : "Sending…"}</time>
                          {item.status !== "failed" && (
                            <MessageStatusLines seen={false} pending={item.status === "sending"} />
                          )}
                        </div>
                        <div className="message-bubble-wrap">
                          <div className={`message-bubble${item.replyTo ? " has-reply" : ""}${item.status === "failed" ? " is-failed" : " is-sending"}`}>
                            {item.replyTo && (
                              <div className="message-reply-quote is-unavailable">
                                <strong>{item.replyTo.senderName || "Member"}</strong>
                                <span>{item.replyTo.textPreview}</span>
                              </div>
                            )}
                            <span className="message-bubble-text">{item.text}</span>
                          </div>
                        </div>
                        {item.status === "failed" && (
                          <div className="message-outbox-failed" role="status">
                            <span>{item.errorMessage || "Not delivered."}</span>
                            <div className="message-outbox-actions">
                              <button type="button" className="btn btn--primary btn--sm" onClick={() => retryOutboxMessage(item)}>Retry</button>
                              <button type="button" className="btn btn--ghost btn--sm" onClick={() => dismissOutboxMessage(item.messageId)}>Remove</button>
                            </div>
                          </div>
                        )}
                      </div>
                    </article>
                  </div>
                ))}
              </div>
              {messageError && <p className="inline-error chat-inline-feedback" role="alert">{messageError}</p>}
              {latestMessageError && <p className="inline-error chat-inline-feedback" role="alert">{latestMessageError}</p>}
              {durationError && <p className="inline-error chat-inline-feedback" role="alert">{durationError}</p>}
              {stagedAttachments.length > 0 && (
                <div className="composer-media-tray" role="region" aria-label="Selected attachments">
                  {stagedAttachments.map((item) => (
                    <div key={item.id} className="composer-media-chip">
                      {item.previewUrl && item.mediaCategory === "image" ? (
                        <img src={item.previewUrl} alt={item.input.fileName} className="composer-media-thumb" />
                      ) : (
                        <span className="composer-media-icon">
                          <Icon name={item.mediaCategory === "video" ? "video" : item.mediaCategory === "audio" ? "mic" : "file"} />
                        </span>
                      )}
                      <div className="composer-media-copy">
                        <strong>{item.input.fileName}</strong>
                        <span>{formatBytes(item.input.sizeBytes)}</span>
                      </div>
                      <button
                        type="button"
                        className="icon-button composer-media-remove"
                        onClick={() => removeStagedAttachment(item.id)}
                        aria-label={`Remove ${item.input.fileName}`}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {replyTarget && (
                <div className="composer-reply-preview" role="region" aria-label="Reply preview">
                  <span className="composer-reply-accent" aria-hidden="true" />
                  <div className="composer-reply-copy">
                    <strong>Replying to {replyTarget.senderName}</strong>
                    <span>{replyTarget.textPreview}</span>
                  </div>
                  <button
                    type="button"
                    className="icon-button composer-reply-cancel"
                    onClick={() => {
                      setReplyTarget(null);
                      if (composerFocusedRef.current) composerRef.current?.focus({ preventScroll: true });
                    }}
                    aria-label="Cancel reply"
                    title="Cancel reply"
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                onChange={(event) => {
                  if (event.target.files?.length) stageWebFiles(event.target.files);
                }}
              />
              <form className="message-composer" onSubmit={(event) => void send(event)}>
                <div className="composer-attach-wrap" ref={attachMenuWrapRef}>
                  {attachMenuOpen && (
                    <div className="composer-attach-popover" role="menu" aria-label="Attach media">
                      <button type="button" role="menuitem" onClick={() => void handleChooseMediaCategory("image")}>
                        <Icon name="image" />Photos
                      </button>
                      <button type="button" role="menuitem" onClick={() => void handleChooseMediaCategory("video")}>
                        <Icon name="video" />Videos
                      </button>
                      <button type="button" role="menuitem" onClick={() => void handleChooseMediaCategory("audio")}>
                        <Icon name="mic" />Audio
                      </button>
                      <button type="button" role="menuitem" onClick={() => void handleChooseMediaCategory("document")}>
                        <Icon name="file" />Documents
                      </button>
                    </div>
                  )}
                  <button
                    className={`icon-button composer-attach${attachMenuOpen ? " is-active" : ""}`}
                    type="button"
                    onClick={() => setAttachMenuOpen((value) => !value)}
                    aria-label="Attach file"
                    title="Attach file"
                    aria-expanded={attachMenuOpen}
                  >
                    <Icon name="plus" />
                  </button>
                </div>
                <div className="composer-field" ref={emojiWrapRef}>
                  {emojiPickerOpen && (
                    <EmojiPicker userId={user?.uid ?? ""} onSelect={insertEmoji} />
                  )}
                  <textarea
                    ref={composerRef}
                    value={draft}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      syncComposerHeight(event.currentTarget);
                    }}
                    onFocus={() => { composerFocusedRef.current = true; }}
                    onBlur={(event) => {
                      if (event.relatedTarget === sendButtonRef.current) return;
                      composerFocusedRef.current = false;
                    }}
                    placeholder="Message..."
                    aria-label="Message..."
                    autoComplete="on"
                    autoCorrect="on"
                    autoCapitalize="sentences"
                    spellCheck={true}
                    inputMode="text"
                    enterKeyHint="send"
                    maxLength={4000}
                    rows={1}
                    disabled={selected.disappearingAfterSeconds > 0}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        void send(undefined, true);
                      }
                    }}
                  />
                  <button
                    className={`composer-smile${emojiPickerOpen ? " is-active" : ""}`}
                    type="button"
                    onMouseDown={(event) => {
                      if (composerFocusedRef.current || document.activeElement === composerRef.current) {
                        event.preventDefault();
                      }
                    }}
                    onClick={() => setEmojiPickerOpen((value) => !value)}
                    aria-label="Add an emoji"
                    title="Add an emoji"
                    aria-expanded={emojiPickerOpen}
                    disabled={selected.disappearingAfterSeconds > 0}
                  >
                    <Icon name="smile" />
                  </button>
                </div>
                <button
                  ref={sendButtonRef}
                  className="send-message-button"
                  type="submit"
                  disabled={(!draft.trim() && stagedAttachments.length === 0) || selected.disappearingAfterSeconds > 0}
                  onMouseDown={(event) => {
                    if (composerFocusedRef.current || document.activeElement === composerRef.current) {
                      preserveFocusOnSendRef.current = true;
                      event.preventDefault();
                    }
                  }}
                  onPointerDown={() => {
                    preserveFocusOnSendRef.current = composerFocusedRef.current || document.activeElement === composerRef.current;
                  }}
                  aria-label="Send message"
                  title="Send message"
                >
                  <Icon name="send" />
                </button>
              </form>
            </div>
            {showInlineDetails && (
              <ChatDetails
                conversation={selected}
                profiles={profiles}
                profileNames={detailsProfileNames}
                profileAvatars={profileAvatars}
                nicknames={nicknames}
                conversationMuted={memberStates[selected.id]?.muted}
                userId={user?.uid ?? ""}
                open={true}
                isDrawer={false}
                chatTheme={activeChatThemeId}
                onChangeChatTheme={handleChangeChatTheme}
                appTheme={appTheme}
                mediaMessages={mediaMessages}
                localMediaByKey={localMediaByKey}
                onOpenLightbox={(entry, media) => setLightboxState({ entry, media })}
                onDownloadMedia={(media) => {
                  if (user) {
                    void enqueueMediaDownload({ user, media }).catch((caught) => {
                      setMessageError(errorText(caught, "Download failed."));
                    });
                  }
                }}
                onClose={() => setDetailsDesktopOpen(false)}
                onSearchThread={openThreadSearch}
                onSaveNickname={saveNickname}
                onRemoveNickname={removeNickname}
                onDurationChange={(seconds) => { setDurationError(""); void updateDisappearingDuration(selected.id, seconds).catch((caught) => setDurationError(errorText(caught, "Could not update message duration."))); }}
              />
            )}
          </div>
          {showDrawerDetails && (
            <ChatDetails
              conversation={selected}
              profiles={profiles}
              profileNames={detailsProfileNames}
              profileAvatars={profileAvatars}
              nicknames={nicknames}
              conversationMuted={memberStates[selected.id]?.muted}
              userId={user?.uid ?? ""}
              open={true}
              isDrawer={true}
              chatTheme={activeChatThemeId}
              onChangeChatTheme={handleChangeChatTheme}
              appTheme={appTheme}
              mediaMessages={mediaMessages}
              localMediaByKey={localMediaByKey}
              onOpenLightbox={(entry, media) => setLightboxState({ entry, media })}
              onDownloadMedia={(media) => {
                if (user) {
                  void enqueueMediaDownload({ user, media }).catch((caught) => {
                    setMessageError(errorText(caught, "Download failed."));
                  });
                }
              }}
              onClose={() => setDetailsDrawerOpen(false)}
              onSearchThread={openThreadSearch}
              onSaveNickname={saveNickname}
              onRemoveNickname={removeNickname}
              onDurationChange={(seconds) => { setDurationError(""); void updateDisappearingDuration(selected.id, seconds).catch((caught) => setDurationError(errorText(caught, "Could not update message duration."))); }}
            />
          )}
          </>}
        </> : loading ? <div className="chat-no-selection"><CaduxLoader label="Loading conversations" /></div> : <div className="chat-no-selection"><span className="empty-chat-icon"><Icon name="message" /></span><h1>Your messages live here.</h1><p>{error || "Choose a conversation or start a new one."}</p>{error && <button className="btn btn--ghost" type="button" onClick={() => window.location.reload()}>Retry</button>}</div>}
      </section>
      {lightboxState && (
        <MediaLightbox
          entry={lightboxState.entry}
          onClose={() => setLightboxState(null)}
          onSave={() => {
            void saveOrOpenDownloadedMedia({ ...lightboxState.entry, openExternally: false })
              .then(() => setActionToast("Saved to device"))
              .catch((caught) => setMessageError(errorText(caught, "Could not save media.")));
          }}
          onOpenExternal={() => {
            void saveOrOpenDownloadedMedia({ ...lightboxState.entry, openExternally: true })
              .catch((caught) => setMessageError(errorText(caught, "Could not open media.")));
          }}
        />
      )}
      {actionToast && <div className="chat-action-toast" role="status">{actionToast}</div>}
      {contextMenu && createPortal(<div className="message-context-menu" role="menu" aria-label="Message actions" style={{ left: contextMenu.left, top: contextMenu.top }}>
        <button type="button" role="menuitem" onClick={() => startReply(contextMenu.message)}><Icon name="reply" />Reply</button>
        <button type="button" role="menuitem" onClick={() => void copyMessage(contextMenu.message)}><Icon name="copy" />Copy</button>
        <button type="button" role="menuitem" onClick={() => void hideSelectedMessage(contextMenu.message)}><Icon name="close" />Delete from me</button>
        {contextMenu.own && <button type="button" role="menuitem" className="is-danger" onClick={() => void deleteSelectedMessage(contextMenu.message)}><Icon name="close" />Delete for everyone</button>}
      </div>, document.body)}
      {chatLockDialog && (
        <ChatLockDialog
          key={`${chatLockDialog.conversationId}:${chatLockDialog.mode}`}
          mode={chatLockDialog.mode}
          conversationTitle={(() => {
            const conversation = conversations.find((item) => item.id === chatLockDialog.conversationId);
            return conversation ? conversationTitle(conversation, user?.uid ?? "", profileNames, memberStates[conversation.id]?.nicknames) : "this chat";
          })()}
          legacyLocked={chatLockDialog.legacyLocked}
          onCancel={() => setChatLockDialog(null)}
          onSubmit={submitChatLockPassword}
        />
      )}
    </div>
  );
}

function MobileSubpageNav() {
  const { isCompactViewport } = useAppShell();
  if (!isCompactViewport) return null;
  return (
    <div className="app-mobile-subnav">
      <Link className="btn btn--ghost btn--sm" to={ROUTES.chat}><Icon name="arrow-left" />Messages</Link>
      <div className="app-mobile-subnav-actions">
        <AccountMenuSlot />
      </div>
    </div>
  );
}

export function ProfilePage() {
  const { user } = useAuth();
  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [avatar, setAvatar] = useState<ProfileAvatar>(PROFILE_AVATARS[0]);
  const [avatarSource, setAvatarSource] = useState<AvatarSource>("emoji");
  const initialGoogle = extractGoogleProfileInfo(user);
  const [googleConnected, setGoogleConnected] = useState(initialGoogle.connected);
  const [googlePhotoUrl, setGooglePhotoUrl] = useState<string | null>(initialGoogle.photoUrl);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleError, setGoogleError] = useState("");
  const [saved, setSaved] = useState(false);
  const [avatarSaved, setAvatarSaved] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const info = extractGoogleProfileInfo(user);
    setGoogleConnected(info.connected);
    if (info.photoUrl) setGooglePhotoUrl(info.photoUrl);
  }, [user]);

  useEffect(() => {
    let cancelled = false;
    if (!user) return () => { cancelled = true; };
    void getUserProfile(user.uid).then((value) => {
      if (cancelled || !value) return;
      setProfile(value);
      setDisplayName(value.displayName);
      if (PROFILE_AVATARS.includes(value.profileAvatar as ProfileAvatar)) setAvatar(value.profileAvatar as ProfileAvatar);
      if (value.avatarSource === "google" && isValidGooglePhotoUrl(value.googlePhotoUrl)) {
        setAvatarSource("google");
        setGooglePhotoUrl(value.googlePhotoUrl);
      } else {
        setAvatarSource("emoji");
      }
    }).catch((caught) => { if (!cancelled) setError(errorText(caught, "Profile could not be loaded.")); });
    return () => { cancelled = true; };
  }, [user]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user) return;
    setBusy(true); setSaved(false); setError("");
    try {
      await updateUserProfile(user.uid, displayName);
      await updateProfile(user, { displayName: displayName.trim() });
      setProfile((current) => current ? { ...current, displayName: displayName.trim() } : current);
      setSaved(true);
    } catch (caught) { setError(errorText(caught, "Profile could not be updated.")); }
    finally { setBusy(false); }
  }

  async function handleConnectGooglePhoto() {
    if (!user || googleBusy) return;
    setGoogleBusy(true);
    setGoogleError("");
    setAvatarSaved(false);
    try {
      const info = await connectGoogleAccountForPhoto(user);
      setGoogleConnected(info.connected);
      if (info.photoUrl) {
        setGooglePhotoUrl(info.photoUrl);
        setAvatarSource("google");
      } else {
        setGoogleError("Your connected Google account does not have a public profile photo set.");
      }
    } catch (caught) {
      setGoogleError(errorText(caught, "Could not connect your Google account photo. Please try again."));
    } finally {
      setGoogleBusy(false);
    }
  }

  async function saveAvatar() {
    if (!user) return;
    setBusy(true); setError(""); setAvatarSaved(false); setGoogleError("");
    try {
      if (avatarSource === "google") {
        const photoToSave = googlePhotoUrl ?? (isValidGooglePhotoUrl(profile?.googlePhotoUrl) ? profile.googlePhotoUrl : "");
        if (!photoToSave) {
          setGoogleError("Connect a Google account with a profile photo first, or choose a Cadux emoji avatar.");
          return;
        }
        await updateGoogleProfileAvatar(user.uid, photoToSave, avatar);
        setProfile((current) => current ? {
          ...current,
          profileAvatar: avatar,
          avatarSource: "google",
          googlePhotoUrl: photoToSave,
        } : current);
      } else {
        await updateProfileAvatar(user.uid, avatar);
        setProfile((current) => current ? { ...current, profileAvatar: avatar, avatarSource: "emoji" } : current);
      }
      setAvatarSaved(true);
    } catch (caught) { setError(errorText(caught, "Profile picture could not be saved.")); }
    finally { setBusy(false); }
  }

  const effectivePreviewPhoto = googlePhotoUrl ?? (isValidGooglePhotoUrl(profile?.googlePhotoUrl) ? profile.googlePhotoUrl : null);
  const currentSavedSource: AvatarSource = profile?.avatarSource === "google" && isValidGooglePhotoUrl(profile?.googlePhotoUrl)
    ? "google"
    : "emoji";
  const unchangedAvatar = avatarSource === "google"
    ? currentSavedSource === "google" && effectivePreviewPhoto === profile?.googlePhotoUrl
    : currentSavedSource === "emoji" && avatar === profile?.profileAvatar;

  return (
    <section className="settings-page">
      <MobileSubpageNav />
      <p className="eyebrow">Your account</p><h1>Profile</h1><p className="settings-lede">Manage the profile information other Cadux users can see.</p>
      <section className="settings-card">
        <h2>Profile picture</h2>
        <div className="profile-avatar-summary">
          <AvatarBadge
            className="profile-avatar-preview"
            avatarSource={avatarSource}
            googlePhotoUrl={effectivePreviewPhoto ?? undefined}
            emoji={avatar}
          />
          <div className="profile-avatar-meta">
            <strong>{avatarSource === "google" && effectivePreviewPhoto ? "Google account profile photo" : "Cadux emoji avatar"}</strong>
            <span className="small-note">
              Active on your profile: {currentSavedSource === "google" ? "Google photo" : `Emoji (${profile?.profileAvatar ?? "🙂"})`}
            </span>
          </div>
        </div>

        <div className={`profile-google-card${avatarSource === "google" ? " is-selected" : ""}`}>
          <div className="profile-google-copy">
            <div className="profile-google-heading">
              <GoogleMark />
              <div>
                <strong>Google Account Photo</strong>
                <p className="small-note">
                  {googleConnected
                    ? effectivePreviewPhoto
                      ? "Preview your official Google account photo before saving."
                      : "Google account connected, but no public Google photo is available."
                    : "Connect your Google account using basic profile permissions (openid, profile, email)."}
                </p>
              </div>
            </div>
            {effectivePreviewPhoto && (
              <AvatarBadge className="profile-google-thumb" avatarSource="google" googlePhotoUrl={effectivePreviewPhoto} emoji="🙂" />
            )}
          </div>
          <div className="profile-google-actions">
            {effectivePreviewPhoto && (
              <button
                type="button"
                className={`btn btn--sm ${avatarSource === "google" ? "btn--primary" : "btn--ghost"}`}
                aria-pressed={avatarSource === "google"}
                onClick={() => { setAvatarSource("google"); setAvatarSaved(false); setGoogleError(""); }}
              >
                {avatarSource === "google" ? "Google photo selected" : "Use Google photo"}
              </button>
            )}
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void handleConnectGooglePhoto()}
              disabled={googleBusy}
            >
              {googleBusy ? "Connecting Google…" : googleConnected ? "Refresh Google photo" : "Connect Google account"}
            </button>
          </div>
          {googleError && <p className="form-error" role="alert">{googleError}</p>}
        </div>

        <div className="profile-emoji-header">
          <strong>Or choose a Cadux emoji avatar</strong>
          {avatarSource === "google" && <span className="small-note">Tap any emoji below to switch back to an emoji avatar.</span>}
        </div>
        <div className="emoji-selector" role="group" aria-label="Choose a profile picture emoji">
          {PROFILE_AVATARS.map((emoji) => {
            const isSelected = avatarSource === "emoji" && avatar === emoji;
            return (
              <button
                key={emoji}
                className={`emoji-choice${isSelected ? " is-selected" : ""}`}
                type="button"
                aria-pressed={isSelected}
                aria-label={`Choose ${emoji}`}
                onClick={() => { setAvatar(emoji); setAvatarSource("emoji"); setAvatarSaved(false); setGoogleError(""); }}
              >
                <span aria-hidden="true">{emoji}</span>
              </button>
            );
          })}
        </div>
        {avatarSaved && <p className="success-message" role="status">Profile picture saved.</p>}
        <button className="btn btn--primary" type="button" onClick={() => void saveAvatar()} disabled={busy || unchangedAvatar}>{busy ? "Saving…" : "Save profile picture"}</button>
      </section>
      <form className="settings-card profile-form" onSubmit={(event) => void submit(event)}>
        <h2>Profile information</h2>
        <p>Your username is how friends and family can find you. Your Google email stays private.</p>
        <p className="profile-username-value">{profile?.username ? `@${profile.username}` : "Choose a username in Settings."}</p>
        <label className="field-label" htmlFor="profile-display-name">Display name</label>
        <input id="profile-display-name" className="text-input" maxLength={80} minLength={1} value={displayName} onChange={(event) => setDisplayName(event.target.value)} required />
        <label className="field-label" htmlFor="profile-email">Google account</label>
        <input id="profile-email" className="text-input" value={user?.email ?? ""} readOnly />
        <p className="small-note">Your email and date of birth are not shown in public profiles.</p>
        {saved && <p className="success-message" role="status">Profile saved.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn btn--primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save profile"}</button>
      </form>
    </section>
  );
}

function AndroidUpdatesSettingsCard() {
  const [currentVersion, setCurrentVersion] = useState("");
  const [checking, setChecking] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AndroidUpdateInfo | null>(null);
  const { opening, statusMessage, error, setStatusMessage, setError, openUpdatePage } = useAndroidUpdateInstaller();

  useEffect(() => {
    void getAndroidAppInfo().then((info) => {
      if (info?.versionName) setCurrentVersion(info.versionName);
    }).catch(() => undefined);
  }, []);

  async function checkUpdates() {
    if (checking || opening) return;
    setChecking(true);
    setError("");
    setStatusMessage("");
    try {
      const info = await checkAndroidUpdate();
      setUpdateInfo(info);
      if (info?.currentVersion) setCurrentVersion(info.currentVersion);
      if (info && !info.updateAvailable) {
        setStatusMessage(`You are on the latest version (${info.currentVersion}).`);
      }
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : "Could not check GitHub Releases for updates.");
    } finally {
      setChecking(false);
    }
  }

  const sizeLabel = updateInfo ? formatMegabytes(updateInfo.assetSize) : "";
  const releaseTargetUrl = updateInfo ? (updateInfo.htmlUrl || updateInfo.downloadUrl) : "";

  return (
    <section className="settings-card">
      <h2>App updates</h2>
      <p>Installed Android version: <strong>{currentVersion || "1.11"}</strong>. Check GitHub Releases and download the latest APK in your browser.</p>
      {updateInfo?.updateAvailable && (
        <div className="setup-notice" role="status">
          <strong>Update available: {updateInfo.latestVersion}</strong>
          <span>{updateInfo.releaseName || updateInfo.assetName}{sizeLabel ? ` · ${sizeLabel}` : ""}</span>
        </div>
      )}
      {statusMessage && <p className="success-message" role="status">{statusMessage}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="account-error-actions">
        <button className="btn btn--ghost" type="button" onClick={() => void checkUpdates()} disabled={checking || opening}>
          {checking ? "Checking…" : "Check for updates"}
        </button>
        {updateInfo?.updateAvailable && (
          <button className="btn btn--primary" type="button" onClick={() => void openUpdatePage(releaseTargetUrl)} disabled={opening}>
            {opening ? "Opening…" : `Download ${updateInfo.latestVersion}`}
          </button>
        )}
      </div>
    </section>
  );
}

export function SettingsPage() {
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [username, setUsername] = useState("");
  const [usernameStatus, setUsernameStatus] = useState<"idle" | "invalid" | "checking" | "available" | "taken" | "error">("idle");
  const [usernameCheck, setUsernameCheck] = useState("");
  const [usernameSuggestions, setUsernameSuggestions] = useState<string[]>([]);
  const [usernameBusy, setUsernameBusy] = useState(false);
  const [usernameSaved, setUsernameSaved] = useState(false);
  const [deletionBusy, setDeletionBusy] = useState(false);
  const [deletionError, setDeletionError] = useState("");
  const [deletionComplete, setDeletionComplete] = useState(false);
  const [notifPrefs, setNotifPrefs] = useState(() => loadNotificationPreferences(user?.uid ?? ""));
  const [notifPermission, setNotifPermission] = useState<"granted" | "denied" | "prompt" | "unsupported">("prompt");
  const [callPermissionStatus, setCallPermissionStatus] = useState<AndroidIncomingCallPermissionStatus | null>(null);
  const [backgroundOperationStatus, setBackgroundOperationStatus] = useState<{ supported: boolean; unrestricted: boolean } | null>(null);
  const [notifSaved, setNotifSaved] = useState(false);
  const [notifError, setNotifError] = useState("");
  const usernameNormalized = normalizeUsername(username);
  const usernameError = usernameValidationError(username);

  useEffect(() => {
    let cancelled = false;
    void getSystemNotificationPermissionStatus().then((status) => {
      if (!cancelled) setNotifPermission(status);
    }).catch(() => undefined);
    const refreshNativeCallStatus = () => {
      if (!isAndroidNative()) return;
      void getAndroidBackgroundOperationStatus().then((status) => {
        if (!cancelled && status) setBackgroundOperationStatus(status);
      });
      void getAndroidIncomingCallPermissionStatus().then((status) => {
        if (!cancelled && status) {
          setCallPermissionStatus(status);
          setNotifPermission(status.notificationsGranted ? "granted" : "denied");
        }
      }).catch(() => undefined);
    };
    refreshNativeCallStatus();
    if (typeof window !== "undefined" && isAndroidNative()) {
      window.addEventListener("cadux:app-resume", refreshNativeCallStatus);
    }
    if (!user) {
      return () => {
        cancelled = true;
        if (typeof window !== "undefined") window.removeEventListener("cadux:app-resume", refreshNativeCallStatus);
      };
    }
    setNotifPrefs(loadNotificationPreferences(user.uid));
    void getUserProfile(user.uid).then((value) => {
      if (cancelled || !value) return;
      setProfile(value);
      setUsername(value.username ?? "");
    }).catch((caught) => { if (!cancelled) setError(errorText(caught, "Account details could not be loaded.")); });
    void getUserSettings(user.uid).then((settings) => {
      if (cancelled || !settings) return;
      const merged = {
        notificationsEnabled: settings.notificationsEnabled !== false,
        inAppNotifications: settings.inAppNotifications !== false,
        showMessagePreview: settings.showMessagePreview !== false,
      };
      setNotifPrefs(merged);
      saveLocalNotificationPreferences(user.uid, merged);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      if (typeof window !== "undefined") window.removeEventListener("cadux:app-resume", refreshNativeCallStatus);
    };
  }, [user]);

  useEffect(() => {
    setUsernameCheck("");
    setUsernameSuggestions([]);
    if (!username.trim() || usernameNormalized === profile?.username) {
      setUsernameStatus("idle");
      return;
    }
    if (usernameError) {
      setUsernameStatus("invalid");
      return;
    }
    let cancelled = false;
    setUsernameStatus("checking");
    const timer = window.setTimeout(() => {
      void checkUsernameAvailability(usernameNormalized).then((availability) => {
        if (cancelled) return;
        setUsernameCheck(usernameNormalized);
        setUsernameStatus(availability);
        if (availability === "taken") setUsernameSuggestions(suggestUsernames(usernameNormalized));
      }).catch(() => { if (!cancelled) setUsernameStatus("error"); });
    }, 280);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [username, usernameError, usernameNormalized, profile?.username]);

  async function updateNotificationPref(patch: Partial<typeof notifPrefs>) {
    if (!user) return;
    const next = { ...notifPrefs, ...patch };
    setNotifPrefs(next);
    setNotifSaved(false);
    setNotifError("");
    saveLocalNotificationPreferences(user.uid, next);
    dispatchNotificationPreferencesChanged();
    try {
      await saveNotificationSettings(user.uid, next, theme);
      setNotifSaved(true);
    } catch (caught) {
      setNotifError(errorText(caught, "Notification settings were saved locally but could not sync to Firebase."));
    }
  }

  async function enableSystemNotifications() {
    setNotifError("");
    if (isAndroidNative() && notifPermission === "denied") {
      await openAndroidNotificationSettings();
      return;
    }
    const result = await requestSystemNotificationPermission();
    setNotifPermission(result);
    if (result === "granted" && user) {
      await updateNotificationPref({ notificationsEnabled: true });
      await registerCurrentDevicePushToken(user.uid).catch(() => undefined);
    }
  }

  async function changeTheme(next: ThemeName) {
    setTheme(next); setSaved(false); setError("");
    if (!user) return;
    try { await saveTheme(user.uid, next); setSaved(true); }
    catch (caught) { setError(errorText(caught, "Theme was saved on this device but not in Firebase.")); }
  }

  async function saveUsername(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || usernameStatus !== "available" || usernameCheck !== usernameNormalized || !window.confirm(`Change your username to @${usernameNormalized}?`)) return;
    setUsernameBusy(true); setError(""); setUsernameSaved(false);
    try {
      await changeUsername(user.uid, usernameNormalized);
      const updated = await getUserProfile(user.uid);
      setProfile(updated);
      setUsername(updated?.username ?? usernameNormalized);
      setUsernameSaved(true);
    } catch (caught) { setError(errorText(caught, "Username could not be changed. It may have just been claimed by someone else.")); }
    finally { setUsernameBusy(false); }
  }

  async function deleteAccount() {
    if (!user || deletionBusy || !accountDeletionEnabled) return;
    if (!window.confirm("Permanently delete your Cadux account? Your personal profile and access will be removed. Other people retain the conversation history with your identity removed. This cannot be undone.")) return;
    setDeletionBusy(true);
    setDeletionError("");
    try {
      await reauthenticateWithGoogle(user);
      await deleteCaduxAccount();
      setDeletionComplete(true);
      try { localStorage.removeItem("cadux-theme"); } catch { /* The account data has already been removed by the backend. */ }
      await signOut();
      navigate(ROUTES.login, { replace: true, state: { accountDeleted: true } });
    } catch (caught) {
      const code = typeof caught === "object" && caught !== null && "code" in caught ? String(caught.code) : "";
      setDeletionError(code === "functions/not-found"
        ? "The trusted account-deletion service is not deployed for this build. Cadux did not receive a deletion confirmation."
        : errorText(caught, "Cadux did not receive confirmation that account deletion completed. If the request was interrupted, sign in again and retry."));
    } finally {
      setDeletionBusy(false);
    }
  }

  return (
    <section className="settings-page">
      <MobileSubpageNav />
      <p className="eyebrow">Preferences</p><h1>Settings</h1><p className="settings-lede">Manage your account, appearance, and support preferences.</p>
      <section className="settings-card"><h2>Account</h2><p>Signed in with Google as {user?.displayName ?? "Cadux member"}. Your email is private.</p><Link className="btn btn--ghost" to={ROUTES.profile}>Open profile</Link></section>
      <form className="settings-card username-settings" onSubmit={(event) => void saveUsername(event)}>
        <h2>Your Cadux ID</h2><p>Your username is your Cadux ID. Other members can use it to find you.</p>
        <p className="profile-username-value">{profile?.username ? `@${profile.username}` : "No username selected yet."}</p>
        <label className="field-label" htmlFor="settings-username">Change username</label>
        <input id="settings-username" className="text-input" autoComplete="username" autoCapitalize="none" spellCheck={false} minLength={3} maxLength={20} value={username} onChange={(event) => { setUsername(event.target.value); setUsernameSaved(false); setError(""); }} aria-describedby="settings-username-result" required />
        <p id="settings-username-result" className={`username-result${usernameStatus === "invalid" || usernameStatus === "taken" || usernameStatus === "error" ? " is-error" : ""}`} aria-live="polite">
          {usernameStatus === "idle" && (profile?.username ? "Enter a new username to check availability." : "Choose a username for your account.")}
          {usernameStatus === "invalid" && (usernameError ?? "Invalid username.")}
          {usernameStatus === "checking" && "Checking availability…"}
          {usernameStatus === "available" && usernameCheck === usernameNormalized && "Username available."}
          {usernameStatus === "taken" && "Username already taken."}
          {usernameStatus === "error" && "Could not check username availability. Check your connection and try again."}
        </p>
        {usernameSuggestions.length > 0 && <div className="username-suggestions" aria-label="Suggested usernames">{usernameSuggestions.map((suggestion) => <button key={suggestion} className="username-suggestion" type="button" onClick={() => { setUsername(suggestion); setUsernameSaved(false); setError(""); }}>{suggestion}</button>)}</div>}
        {usernameSaved && <p className="success-message" role="status">Username updated.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn btn--primary" type="submit" disabled={usernameBusy || usernameStatus !== "available" || usernameCheck !== usernameNormalized}>{usernameBusy ? "Changing…" : "Change username"}</button>
      </form>
      <section className="settings-card"><h2>Appearance</h2><p>Theme preference is saved on this device and in your Cadux settings.</p><div className="theme-choice-row"><button className={`theme-choice${theme === "light" ? " is-selected" : ""}`} type="button" onClick={() => void changeTheme("light")}><Icon name="sun" /><span>Light</span></button><button className={`theme-choice${theme === "dark" ? " is-selected" : ""}`} type="button" onClick={() => void changeTheme("dark")}><Icon name="moon" /><span>Dark</span></button></div>{saved && <p className="success-message" role="status">Theme saved.</p>}{error && <p className="form-error" role="alert">{error}</p>}</section>
      <section className="settings-card">
        <h2>Notifications</h2>
        <p>Control real-time in-app banners, background push alerts, and notification preview privacy.</p>
        <div className="details-row">
          <span className="details-row-label"><Icon name="bell" />Message notifications</span>
          <button
            type="button"
            role="switch"
            aria-checked={notifPrefs.notificationsEnabled}
            aria-label="Enable message notifications"
            className={`cadux-switch${notifPrefs.notificationsEnabled ? " is-on" : ""}`}
            onClick={() => void updateNotificationPref({ notificationsEnabled: !notifPrefs.notificationsEnabled })}
          />
        </div>
        <div className="details-row">
          <span className="details-row-label"><Icon name="message" />In-app message banners</span>
          <button
            type="button"
            role="switch"
            aria-checked={notifPrefs.inAppNotifications}
            aria-label="Show in-app notification banners"
            className={`cadux-switch${notifPrefs.inAppNotifications ? " is-on" : ""}`}
            onClick={() => void updateNotificationPref({ inAppNotifications: !notifPrefs.inAppNotifications })}
          />
        </div>
        <div className="details-row">
          <span className="details-row-label"><Icon name="lock" />Show message previews</span>
          <button
            type="button"
            role="switch"
            aria-checked={notifPrefs.showMessagePreview}
            aria-label="Show message previews in notifications"
            className={`cadux-switch${notifPrefs.showMessagePreview ? " is-on" : ""}`}
            onClick={() => void updateNotificationPref({ showMessagePreview: !notifPrefs.showMessagePreview })}
          />
        </div>
        <div className="account-error-actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => void enableSystemNotifications()}
            disabled={notifPermission === "granted" || notifPermission === "unsupported"}
          >
            {notifPermission === "granted"
              ? "Device notifications enabled"
              : notifPermission === "denied"
                ? (isAndroidNative() ? "Notifications blocked in Android settings" : "Notifications blocked in browser settings")
                : notifPermission === "unsupported"
                  ? "Browser notifications unavailable"
                  : "Allow device notifications"}
          </button>
          {isAndroidNative() && callPermissionStatus?.needsFullScreenPermission && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void openAndroidFullScreenIntentSettings()}
            >
              Allow full-screen calls
            </button>
          )}
          {isAndroidNative() && callPermissionStatus?.callChannelAlertable === false && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void openAndroidNotificationSettings()}
            >
              Fix Incoming Calls channel
            </button>
          )}
        </div>
        {isAndroidNative() && callPermissionStatus && (
          <p className={callPermissionStatus.canUseFullScreenIntent ? "small-note" : "inline-notice"} role="status">
            {callPermissionStatus.canUseFullScreenIntent
              ? "Full-screen incoming calls on the lock screen are enabled. Note: explicitly choosing Force Stop in Android Settings blocks background alerts until you open Cadux again."
              : "Full-screen incoming call access is disabled on this Android device. Cadux will still show high-priority heads-up call notifications with Accept, Message, and Decline buttons, or you can enable full-screen access in Android Settings."}
          </p>
        )}
        {isAndroidNative() && callPermissionStatus?.callChannelAlertable === false && (
          <p className="inline-notice" role="status">
            The Incoming Calls notification channel importance was lowered below Urgent in Android Settings, which suppresses heads-up and full-screen call alerts.
          </p>
        )}
        {isAndroidNative() && callPermissionStatus && (callPermissionStatus.ringerMode === "silent" || callPermissionStatus.ringerMode === "vibrate" || callPermissionStatus.ringVolumeZero) && (
          <p className="small-note" role="status">
            {callPermissionStatus.ringerMode === "silent"
              ? "Your phone ringer is currently set to Silent, so incoming call audio and vibration are muted."
              : callPermissionStatus.ringerMode === "vibrate"
                ? "Your phone ringer is currently set to Vibrate, so incoming calls will vibrate without ringtone audio."
                : "Your Android Ring volume is currently turned down to 0, so incoming call ringtones will be silent."}
          </p>
        )}
        {notifSaved && <p className="success-message" role="status">Notification settings saved.</p>}
        {notifError && <p className="form-error" role="alert">{notifError}</p>}
      </section>
      {isAndroidNative() && <section className="settings-card" aria-labelledby="background-operation-title">
        <h2 id="background-operation-title">Optional background operation</h2>
        <p>Android may limit background activity to save battery. Incoming calls continue to use Firebase push notifications as the primary alert path. During an active call, Cadux uses an ongoing foreground-service notification for microphone (and camera when applicable).</p>
        <ol><li>Choose “Open Android app settings”.</li><li>Open Battery usage (the label can vary by Android version or device).</li><li>Select “Unrestricted” if you want Android to apply fewer background battery limits.</li></ol>
        <p className="small-note">This is optional and may increase battery use. Cadux does not start a permanent background service, bypass Force Stop, or guarantee delivery when Android or the network prevents it.</p>
        {backgroundOperationStatus && <p className="small-note" role="status">{!backgroundOperationStatus.supported ? "Battery optimization status is not available on this Android version." : backgroundOperationStatus.unrestricted ? "Android reports that battery optimization is unrestricted for Cadux." : "Android battery optimization is currently active for Cadux."}</p>}
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => void openAndroidBackgroundOperationSettings()}>Open Android app settings</button>
      </section>}
      <StorageBackupSection />
      <section className="settings-card"><h2>Help and support</h2><p>Find help or review safety and reporting information.</p><Link className="btn btn--ghost" to="/support/help">Open Help</Link></section>
      {isAndroidNative() && <AndroidUpdatesSettingsCard />}
      <section className="settings-card settings-danger"><h2>Account deletion</h2><p>Delete your Cadux account and personal profile. Historical messages will remain for other participants with your identity removed.</p><p className="small-note">You will need to reauthenticate with Google. This operation is permanent.</p>{!accountDeletionEnabled && <p className="inline-notice" role="status">Account deletion is disabled in this build. Deploy and verify the trusted deletion service before enabling it.</p>}{deletionComplete && <p className="success-message" role="status">Account deletion completed.</p>}{deletionError && <p className="form-error" role="alert">{deletionError}</p>}<button className="btn btn--danger" type="button" onClick={() => void deleteAccount()} disabled={!accountDeletionEnabled || deletionBusy}>{deletionBusy ? "Reauthenticating and deleting…" : "Delete Cadux account"}</button></section>
      <nav className="settings-legal-links" aria-label="Legal and support"><Link to="/terms">Terms and Conditions</Link><Link to="/privacy-policy">Privacy Policy</Link><Link to="/security">Security</Link><Link to="/support">Support</Link><Link to="/account-deletion">Account deletion information</Link></nav>
    </section>
  );
}
