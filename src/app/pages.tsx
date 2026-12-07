import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { updateProfile } from "firebase/auth";
import { firebaseConfigError, appCheckStatus, emulatorRequested } from "../firebase/client";
import {
  completeOnboarding,
  createDirectConversation,
  createGroupConversation,
  deleteMessage,
  getUserProfile,
  saveTheme,
  sendMessage,
  subscribeConversations,
  subscribeMessages,
  updateDisappearingDuration,
  updateUserProfile,
} from "../firebase/firestore";
import { isAdultOn, isCalendarDate, parseBirthDate } from "../domain/age";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION } from "../domain/policies";
import type { ChatMessage, Conversation, ThemeName, UserProfile } from "../domain/models";
import { useAuth } from "../context/AuthContext";
import { useTheme } from "../context/ThemeContext";
import { Icon } from "../components/Icon";
import { ThemeButton } from "../components/ThemeButton";
import { AppThemeButton } from "../components/AppThemeButton";
import { Spinner } from "../components/Spinner";
import { ROUTES } from "../routes";

function errorText(error: unknown, fallback: string): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  if (code.includes("permission-denied")) return "Cadux could not authorize this action. Check your onboarding and conversation access.";
  if (code.includes("network-request-failed") || code.includes("unavailable")) return "Cadux could not reach Firebase. Check your connection and try again.";
  if (code.includes("popup-closed-by-user")) return "The Google sign-in window was closed before sign-in finished.";
  return fallback;
}

function AuthBrand() {
  return <Link className="auth-brand" to={ROUTES.home} aria-label="Cadux home"><span className="brand-mark-wrap"><svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9.5" fill="#cdef6f" /><path d="M21.7 10.7a7 7 0 1 0 0 10.6" fill="none" stroke="#0a0a0d" strokeWidth="3.1" strokeLinecap="round" /><circle cx="22.7" cy="16" r="1.7" fill="#0a0a0d" /></svg></span><span className="brand-word">cadux</span></Link>;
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!user || accountStatus === "loading") return;
    if (accountStatus === "active") navigate(returnPath ?? ROUTES.chat, { replace: true });
    else if (accountStatus === "needs-onboarding") navigate(ROUTES.onboarding, { replace: true, state: { from: returnPath } });
  }, [user, accountStatus, navigate, returnPath]);

  if (accountStatus === "loading") return <Spinner label="Restoring your Cadux sign-in" />;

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

  return (
    <main className="auth-page">
      <div className="auth-background-mark" aria-hidden="true">C</div>
      <section className="auth-card" aria-labelledby="login-title">
        <div className="auth-card-top"><AuthBrand /><ThemeButton compact /></div>
        <p className="eyebrow">A quieter way to stay close</p>
        <h1 id="login-title">Welcome to <em>Cadux.</em></h1>
        <p className="auth-lede">Sign in with Google to continue. Cadux requires adult age self-declaration and Terms acceptance before opening messages.</p>
        <button className="google-sign-in" type="button" onClick={() => void handleSignIn()} disabled={!firebaseAvailable || busy}>
          <GoogleMark /><span>{busy ? "Opening Google sign-in…" : "Continue with Google"}</span>
        </button>
        {error && <p className="form-error" role="alert">{error}</p>}
        {accountStatus === "error" && <div className="setup-notice setup-notice--warning" role="alert"><strong>Account verification needs attention.</strong><span>{accountError}</span><div className="account-error-actions"><button className="btn btn--ghost" type="button" onClick={() => void retryAccountCheck()} disabled={!user}>Retry account check</button>{user && <button className="btn btn--ghost" type="button" onClick={() => void signOut()}>Sign out</button>}</div></div>}
        {!firebaseAvailable && <div className="setup-notice" role="status"><strong>Firebase setup is incomplete.</strong><span>Add the registered web app values listed in <code>.env.example</code> to your local `.env.local` file. Missing values: {firebaseConfigError?.replace("Missing Firebase web configuration: ", "") ?? "project configuration"}.</span></div>}
        <p className="auth-legal-note">By continuing, you can review the shared <Link to="/terms">Terms and Conditions</Link> and <Link to="/privacy-policy">Privacy Policy</Link>. The current legal text is a placeholder.</p>
        {returnPath && <p className="auth-return-note">After onboarding, Cadux will open the protected page you requested.</p>}
        <div className="auth-status-list"><span><Icon name="shield-check" /> 18+ self-declaration</span><span><Icon name="lock" /> Membership-protected chats</span></div>
        <Link className="auth-back-link" to={ROUTES.home}>Back to Cadux home</Link>
      </section>
    </main>
  );
}

export function OnboardingPage() {
  const { user, refreshAccount } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { theme } = useTheme();
  const returnPath = safeReturnPath((location.state as { from?: unknown } | null)?.from);
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ageIsAdult = isAdultOn(dateOfBirth);
  const dateIsValid = isCalendarDate(dateOfBirth);
  const canContinue = Boolean(user && dateIsValid && ageIsAdult && ageConfirmed && termsAccepted && displayName.trim().length > 0 && displayName.trim().length <= 80 && !busy);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!user || !canContinue) return;
    const parsed = parseBirthDate(dateOfBirth);
    if (!parsed) return setError("Enter a valid date of birth.");
    setBusy(true);
    try {
      await completeOnboarding({ user, displayName, dateOfBirth: parsed, theme });
      const verifiedStatus = await refreshAccount();
      if (verifiedStatus !== "active") {
        setError(verifiedStatus === "error"
          ? "Onboarding was saved, but Cadux could not verify the records with Firestore. Review the rules and retry."
          : "Cadux has not confirmed all onboarding requirements yet. Review the information and retry.");
        return;
      }
      navigate(returnPath ?? ROUTES.chat, { replace: true });
    } catch (caught) {
      setError(errorText(caught, "Cadux could not complete onboarding. Check your connection and try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page onboarding-page">
      <section className="onboarding-card" aria-labelledby="onboarding-title">
        <div className="auth-card-top"><AuthBrand /><ThemeButton compact /></div>
        <p className="eyebrow">One more step</p>
        <h1 id="onboarding-title">Set up your <em>account.</em></h1>
        <p className="auth-lede">Cadux is for adults aged 18 and above. Your date of birth is checked against the eligibility threshold, but Cadux does not independently verify identity or age.</p>

        <form className="onboarding-form" onSubmit={(event) => void handleSubmit(event)}>
          <label className="field-label" htmlFor="display-name">Display name</label>
          <input id="display-name" className="text-input" autoComplete="name" maxLength={80} value={displayName} onChange={(event) => setDisplayName(event.target.value)} required />

          <label className="field-label" htmlFor="date-of-birth">Date of birth</label>
          <input id="date-of-birth" className="text-input" type="date" max={new Date().toISOString().slice(0, 10)} value={dateOfBirth} onChange={(event) => { setDateOfBirth(event.target.value); setError(""); }} required aria-describedby="age-result" />
          <div id="age-result" className={dateOfBirth && (!dateIsValid || !ageIsAdult) ? "eligibility-message is-error" : "eligibility-message"} aria-live="polite">
            {dateOfBirth && (!dateIsValid || !ageIsAdult) ? "Cadux is only available to people aged 18 and above. You cannot continue with this date." : dateOfBirth && ageIsAdult ? `You meet the 18+ date threshold. (Based on the date you entered.)` : "Enter your date of birth to check the 18+ requirement."}
          </div>

          <label className="consent-check"><input type="checkbox" checked={ageConfirmed} onChange={(event) => setAgeConfirmed(event.target.checked)} required /><span>I confirm that I am at least 18 years old.</span></label>
          <label className="consent-check"><input type="checkbox" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} required /><span>I have read and agree to the Cadux <Link to="/terms" target="_blank" rel="noopener">Terms &amp; Conditions</Link>.</span></label>

          <div className="setup-notice setup-notice--warning"><strong>Terms placeholder</strong><span>The Terms page is placeholder content supplied for development. Replace it with approved text and update its version and hash before public launch.</span><span>Current version: {TERMS_POLICY_VERSION} · SHA-256: {TERMS_POLICY_HASH.slice(0, 12)}…</span></div>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn btn--primary onboarding-continue" type="submit" disabled={!canContinue}>{busy ? "Saving your choices…" : "Continue to Cadux"}</button>
        </form>
        <Link className="auth-back-link" to={ROUTES.home}>Back to Cadux home</Link>
      </section>
    </main>
  );
}

interface ConversationItem extends Conversation {
  id: string;
}

function conversationTitle(conversation: ConversationItem, userId: string, profileNames: Record<string, string>): string {
  if (conversation.kind === "group") return conversation.title;
  const peer = conversation.memberIds.find((member) => member !== userId) ?? "";
  return profileNames[peer] ?? "Direct conversation";
}

function formatClock(timestamp: { toDate: () => Date } | null | undefined): string {
  return timestamp ? timestamp.toDate().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
}

function NewConversationForms({ userId, onCreated }: { userId: string; onCreated: (id: string) => void }) {
  const [directId, setDirectId] = useState("");
  const [groupName, setGroupName] = useState("");
  const [groupIds, setGroupIds] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function createDirect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    try { onCreated(await createDirectConversation(userId, directId)); setDirectId(""); }
    catch (caught) { setError(errorText(caught, "Cadux could not start this conversation.")); }
    finally { setBusy(false); }
  }

  async function createGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const ids = groupIds.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
      onCreated(await createGroupConversation(userId, groupName, ids));
      setGroupName(""); setGroupIds("");
    } catch (caught) { setError(errorText(caught, "Cadux could not create this group.")); }
    finally { setBusy(false); }
  }

  return (
    <details className="conversation-create">
      <summary><Icon name="plus" /> New conversation</summary>
      <form onSubmit={(event) => void createDirect(event)}>
        <label className="field-label" htmlFor="new-direct-id">Start one-to-one</label>
        <input id="new-direct-id" className="text-input" value={directId} onChange={(event) => setDirectId(event.target.value)} placeholder="Other person's Cadux ID" autoComplete="off" required />
        <button className="btn btn--primary btn--sm" type="submit" disabled={busy}>{busy ? "Starting…" : "Start chat"}</button>
      </form>
      <form onSubmit={(event) => void createGroup(event)}>
        <label className="field-label" htmlFor="new-group-name">Create a group</label>
        <input id="new-group-name" className="text-input" value={groupName} onChange={(event) => setGroupName(event.target.value)} placeholder="Group name" maxLength={80} required />
        <label className="field-label" htmlFor="new-group-members">Member IDs</label>
        <textarea id="new-group-members" className="text-input" value={groupIds} onChange={(event) => setGroupIds(event.target.value)} placeholder="Enter IDs separated by commas" rows={2} required />
        <button className="btn btn--ghost btn--sm" type="submit" disabled={busy}>{busy ? "Creating…" : "Create group"}</button>
      </form>
      {error && <p className="form-error" role="alert">{error}</p>}
      <p className="small-note">A person must share their exact Cadux ID with you before you can start a conversation. There is no public user directory.</p>
    </details>
  );
}

function ConversationSidebar({ conversations, profileNames, userId, selectedId, onCreated }: {
  conversations: ConversationItem[];
  profileNames: Record<string, string>;
  userId: string;
  selectedId?: string;
  onCreated: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const filtered = useMemo(() => conversations.filter((conversation) => conversationTitle(conversation, userId, profileNames).toLowerCase().includes(search.toLowerCase())), [conversations, profileNames, search, userId]);

  async function copyUserId() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard is unavailable.");
      await navigator.clipboard.writeText(userId);
      setCopyStatus("ID copied.");
    } catch {
      setCopyStatus("Select the ID above to copy it.");
    }
  }

  return (
    <aside className={`conversation-sidebar${selectedId ? " has-selection" : ""}`} aria-label="Conversations">
      <div className="conversation-sidebar-head"><div><p className="eyebrow">Cadux</p><h1>Messages</h1></div><AppThemeButton compact /></div>
      <label className="conversation-search"><Icon name="search" /><span className="sr-only">Search conversations</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search conversations" /></label>
      <NewConversationForms userId={userId} onCreated={onCreated} />
      <div className="conversation-list" role="list" aria-label="Your conversations">
        {filtered.map((conversation) => {
          const title = conversationTitle(conversation, userId, profileNames);
          const active = selectedId === conversation.id;
          return (
            <Link className={`conversation-item${active ? " is-active" : ""}`} key={conversation.id} to={`${ROUTES.chat}/${conversation.id}`} aria-current={active ? "page" : undefined} role="listitem">
              <span className={`conversation-avatar${conversation.kind === "group" ? " is-group" : ""}`}>{title.slice(0, 2).toUpperCase()}</span>
              <span className="conversation-item-copy"><strong>{title}</strong><span>{conversation.lastMessageText || (conversation.kind === "group" ? `${conversation.memberIds.length} members` : "Start the conversation")}</span></span>
              <span className="conversation-item-time">{formatClock(conversation.lastMessageAt)}</span>
            </Link>
          );
        })}
        {!filtered.length && <p className="conversation-empty">{search ? "No conversations match that search." : "Your conversations will appear here."}</p>}
      </div>
      <div className="conversation-sidebar-user"><span className="app-user-avatar">{userId.slice(0, 1).toUpperCase()}</span><span className="conversation-sidebar-id"><strong>Your Cadux ID</strong><span>{userId}</span>{copyStatus && <small aria-live="polite">{copyStatus}</small>}</span><button className="icon-button conversation-copy-id" type="button" onClick={() => void copyUserId()} aria-label="Copy your Cadux ID" title="Copy your Cadux ID"><Icon name="copy" /></button></div>
    </aside>
  );
}

function MessageRow({ message, own, senderName, onDelete }: { message: ChatMessage; own: boolean; senderName: string; onDelete: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const time = formatClock(message.createdAt);
  return (
    <article className={`message-row${own ? " is-own" : ""}`}>
      <div className="message-meta"><strong>{own ? "You" : senderName}</strong><time dateTime={message.createdAt.toDate().toISOString()}>{time}</time></div>
      <div className="message-bubble-wrap">
        <p className="message-bubble">{message.text}</p>
        {own && <button className="message-delete" type="button" onClick={() => setConfirming(true)} aria-label="Delete your message" title="Delete your message"><Icon name="close" /></button>}
      </div>
      {message.expiresAt && <span className="message-expiry">Expires {formatClock(message.expiresAt)}</span>}
      {confirming && <div className="message-confirm" role="group" aria-label="Confirm message deletion"><span>Delete this message for everyone in the conversation?</span><button type="button" onClick={() => { onDelete(); setConfirming(false); }}>Delete</button><button type="button" onClick={() => setConfirming(false)}>Cancel</button></div>}
    </article>
  );
}

function ChatDetails({ conversation, profileNames, open, onClose, onDurationChange }: {
  conversation: ConversationItem;
  profileNames: Record<string, string>;
  open: boolean;
  onClose: () => void;
  onDurationChange: (seconds: number) => void;
}) {
  const memberNames = conversation.memberIds.map((id) => profileNames[id] ?? (id === conversation.createdBy ? "You" : "Cadux member"));
  return (
    <>
      {open && <button className="details-backdrop" type="button" aria-label="Close conversation details" onClick={onClose} />}
      <aside className={`chat-details${open ? " is-open" : ""}`} aria-label="Conversation details">
        <div className="details-head"><h2>Details</h2><button className="icon-button details-close" type="button" onClick={onClose} aria-label="Close details"><Icon name="x" /></button></div>
        <div className="details-conversation-avatar">{conversation.kind === "group" ? conversation.title.slice(0, 2).toUpperCase() : "DM"}</div>
        <h3>{conversation.kind === "group" ? conversation.title : "Direct conversation"}</h3>
        <p className="details-member-count">{conversation.memberIds.length} members</p>
        <section className="details-section"><h4>Members</h4><ul className="details-members">{memberNames.map((name, index) => <li key={`${conversation.memberIds[index]}`}>{name}</li>)}</ul></section>
        <section className="details-section"><label htmlFor="disappearing-duration">Disappearing messages</label><select id="disappearing-duration" value={conversation.disappearingAfterSeconds} onChange={(event) => onDurationChange(Number(event.target.value))}><option value={0}>Off</option><option value={60}>After 1 minute</option><option value={3600}>After 1 hour</option><option value={86400}>After 24 hours</option><option value={604800}>After 7 days</option></select><p className="small-note">Expired messages become unreadable through Firestore Rules. Physical removal requires a Firestore TTL policy and can be delayed.</p></section>
        <div className="encryption-note"><Icon name="lock" /><span><strong>Server-side access</strong><small>No end-to-end encryption. App-managed AES-256-GCM and Cloud KMS are not configured.</small></span></div>
      </aside>
    </>
  );
}

export function ChatPage() {
  const { user } = useAuth();
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [profiles, setProfiles] = useState<Record<string, UserProfile>>({});
  const [loading, setLoading] = useState(true);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [messageLoading, setMessageLoading] = useState(false);
  const [error, setError] = useState("");
  const [messageError, setMessageError] = useState("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [durationError, setDurationError] = useState("");
  const profileNames = useMemo(() => Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id, profile.displayName])), [profiles]);

  useEffect(() => {
    if (!user) return;
    return subscribeConversations(user.uid, (items) => { setConversations(items); setLoading(false); setError(""); }, (caught) => { setError(errorText(caught, "Could not load your conversations.")); setLoading(false); });
  }, [user]);

  useEffect(() => {
    if (!user) return;
    const peerIds = Array.from(new Set(conversations.flatMap((conversation) => conversation.memberIds.filter((id) => id !== user.uid)))).filter((id) => !profiles[id]);
    if (!peerIds.length) return;
    let cancelled = false;
    void Promise.all(peerIds.map(async (id) => [id, await getUserProfile(id)] as const)).then((results) => {
      if (cancelled) return;
      setProfiles((current) => ({ ...current, ...Object.fromEntries(results.filter((result): result is readonly [string, UserProfile] => result[1] !== null)) }));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [conversations, profiles, user]);

  const selected = conversations.find((conversation) => conversation.id === conversationId);
  useEffect(() => {
    if (!conversationId || !selected) { setMessages([]); return; }
    setMessageLoading(true); setMessageError("");
    return subscribeMessages(conversationId, (items) => { setMessages(items); setMessageLoading(false); setMessageError(""); }, (caught) => { setMessageError(errorText(caught, "Could not load messages. Check the Firestore indexes and try again.")); setMessageLoading(false); });
  }, [conversationId, selected]);

  useEffect(() => {
    if (!selected || !selected.lastMessageAt) return;
    const interval = window.setInterval(() => {
      const now = Date.now();
      setMessages((current) => current.filter((message) => message.neverExpires || (message.expiresAt?.toMillis() ?? 0) > now));
    }, 5000);
    return () => window.clearInterval(interval);
  }, [selected]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || !conversationId || !draft.trim() || sending) return;
    setSending(true); setMessageError("");
    try { await sendMessage(conversationId, user.uid, draft); setDraft(""); }
    catch (caught) { setMessageError(errorText(caught, "Message could not be sent.")); }
    finally { setSending(false); }
  }

  function goToConversation(id: string) { navigate(`${ROUTES.chat}/${id}`); }

  const title = selected && user ? conversationTitle(selected, user.uid, profileNames) : "Choose a conversation";
  const peerNames = selected?.memberIds.map((id) => profiles[id]?.displayName ?? (id === user?.uid ? "You" : "Cadux member")) ?? [];

  return (
    <div className="chat-workspace">
      {user && <ConversationSidebar conversations={conversations} profileNames={profileNames} userId={user.uid} selectedId={conversationId} onCreated={goToConversation} />}
      <section className={`chat-panel${conversationId ? " has-selection" : ""}`} aria-label="Conversation">
        {selected ? <>
          <header className="chat-header">
            <button className="back-to-conversations" type="button" onClick={() => navigate(ROUTES.chat)} aria-label="Back to conversations"><Icon name="arrow-left" /></button>
            <span className={`chat-header-avatar${selected.kind === "group" ? " is-group" : ""}`}>{title.slice(0, 2).toUpperCase()}</span>
            <div className="chat-header-copy"><h1>{title}</h1><p>{selected.kind === "group" ? `${selected.memberIds.length} members` : "Direct conversation"}</p></div>
            <button className="icon-button details-open-button" type="button" onClick={() => setDetailsOpen(true)} aria-label="Conversation details"><Icon name="info" /></button>
          </header>
          <div className="chat-content-grid">
            <div className="chat-thread">
              <div className="message-list" role="log" aria-label={`Messages in ${title}`} aria-live="polite" aria-relevant="additions text">
                {messageLoading && <Spinner label="Loading messages" />}
                {!messageLoading && !messages.length && <div className="chat-empty"><span className="empty-chat-icon"><Icon name="message" /></span><h2>Start your conversation.</h2><p>Messages are stored in Firebase and visible to conversation members.</p></div>}
                {messages.map((message) => <MessageRow key={message.id} message={message} own={message.senderId === user?.uid} senderName={profiles[message.senderId]?.displayName ?? peerNames[0] ?? "Cadux member"} onDelete={() => void deleteMessage(selected.id, message.id).catch((caught) => setMessageError(errorText(caught, "Message could not be deleted.")))} />)}
              </div>
              {messageError && <p className="inline-error" role="alert">{messageError}</p>}
              <p className="file-sharing-status">File sharing is unavailable until Cloud Storage is enabled and secured.</p>
              <form className="message-composer" onSubmit={(event) => void send(event)}>
                <textarea value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={`Message ${title}…`} aria-label={`Message ${title}`} maxLength={4000} rows={1} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
                <button className="send-message-button" type="submit" disabled={!draft.trim() || sending} aria-label="Send message" title="Send message"><Icon name="send" /></button>
              </form>
            </div>
            <ChatDetails conversation={selected} profileNames={Object.fromEntries([[user?.uid ?? "", user?.displayName ?? "You"], ...Object.entries(profileNames)])} open={detailsOpen} onClose={() => setDetailsOpen(false)} onDurationChange={(seconds) => { setDurationError(""); void updateDisappearingDuration(selected.id, seconds).catch((caught) => setDurationError(errorText(caught, "Could not update message duration."))); }} />
          </div>
          {durationError && <p className="inline-error" role="alert">{durationError}</p>}
        </> : <div className="chat-no-selection"><span className="empty-chat-icon"><Icon name="message" /></span><h1>{loading ? "Loading conversations…" : "Your messages live here."}</h1><p>{loading ? "Checking your membership-protected conversations." : error || "Choose a conversation or start a new one."}</p>{error && <button className="btn btn--ghost" type="button" onClick={() => window.location.reload()}>Retry</button>}</div>}
      </section>
    </div>
  );
}

export function ProfilePage() {
  const { user } = useAuth();
  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setDisplayName(user?.displayName ?? ""), [user]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user) return;
    setBusy(true); setSaved(false); setError("");
    try {
      await updateUserProfile(user.uid, displayName);
      await updateProfile(user, { displayName: displayName.trim() });
      setSaved(true);
    } catch (caught) { setError(errorText(caught, "Profile could not be updated.")); }
    finally { setBusy(false); }
  }

  return <section className="settings-page"><p className="eyebrow">Your account</p><h1>Profile</h1><p className="settings-lede">Manage the information shown to other Cadux users.</p><form className="settings-card profile-form" onSubmit={(event) => void submit(event)}><label className="field-label" htmlFor="profile-display-name">Display name</label><input id="profile-display-name" className="text-input" maxLength={80} minLength={1} value={displayName} onChange={(event) => setDisplayName(event.target.value)} required /><label className="field-label" htmlFor="profile-email">Google account</label><input id="profile-email" className="text-input" value={user?.email ?? ""} readOnly /><p className="small-note">Your email and date of birth are not shown in public profiles.</p>{saved && <p className="success-message" role="status">Profile saved.</p>}{error && <p className="form-error" role="alert">{error}</p>}<button className="btn btn--primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save profile"}</button></form></section>;
}

export function SettingsPage() {
  const { user } = useAuth();
  const { theme, setTheme } = useTheme();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [deletionOpen, setDeletionOpen] = useState(false);

  async function changeTheme(next: ThemeName) {
    setTheme(next); setSaved(false); setError("");
    if (!user) return;
    try { await saveTheme(user.uid, next); setSaved(true); }
    catch (caught) { setError(errorText(caught, "Theme was saved on this device but not in Firebase.")); }
  }

  return (
    <section className="settings-page">
      <p className="eyebrow">Preferences</p><h1>Settings</h1><p className="settings-lede">Choose how Cadux looks and review the services that are available.</p>
      <section className="settings-card"><h2>Appearance</h2><p>Theme preference is saved on this device and in your Cadux settings.</p><div className="theme-choice-row"><button className={`theme-choice${theme === "light" ? " is-selected" : ""}`} type="button" onClick={() => void changeTheme("light")}>Light</button><button className={`theme-choice${theme === "dark" ? " is-selected" : ""}`} type="button" onClick={() => void changeTheme("dark")}>Dark</button><AppThemeButton compact /></div>{saved && <p className="success-message" role="status">Theme saved.</p>}{error && <p className="form-error" role="alert">{error}</p>}</section>
      <section className="settings-card"><h2>Availability</h2><ul className="service-status-list"><li><span>Google Sign-In and Firestore</span><strong>{emulatorRequested ? "Local emulator" : "Configuration required"}</strong></li><li><span>Firebase App Check</span><strong>{appCheckStatus === "initialized" ? "Client initialized; enforcement pending" : "Not configured"}</strong></li><li><span>File uploads</span><strong>Unavailable — Cloud Storage is disabled</strong></li><li><span>KMS encryption</span><strong>Unavailable — Cloud Functions and KMS are not configured</strong></li></ul></section>
      <section className="settings-card settings-danger"><h2>Account deletion</h2><p>Automated deletion is not available until a trusted server-side cleanup service is configured. Cadux will not pretend that signing out deletes your account or messages.</p><button className="btn btn--ghost" type="button" onClick={() => setDeletionOpen((value) => !value)} aria-expanded={deletionOpen}>View deletion status</button>{deletionOpen && <p className="inline-notice" role="status">Deletion requests are not submitted or processed by this build. Cloud Functions and a retention policy are required first.</p>}</section>
      <nav className="settings-legal-links" aria-label="Legal and support"><Link to="/terms">Terms and Conditions</Link><Link to="/privacy-policy">Privacy Policy</Link><Link to="/security">Security</Link><Link to="/support">Support</Link><Link to="/account-deletion">Account deletion information</Link></nav>
    </section>
  );
}
