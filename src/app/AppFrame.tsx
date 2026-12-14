import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { AppThemeButton } from "../components/AppThemeButton";
import { Icon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { getUserProfile, subscribeConversations } from "../firebase/firestore";
import { firebaseWebConfig } from "../firebase/client";
import type { UserProfile } from "../domain/models";
import { ROUTES } from "../routes";
import {
  clearAndroidBackgroundCredentials,
  clearAndroidConversationNotification,
  isAndroidNative,
  markAndroidLastNotifiedMessage,
  requestAndroidNotificationPermission,
  showAndroidMessageNotification,
  syncAndroidBackgroundCredentials,
} from "../native/android";
import caduxLogo from "../../assets/cadux-logo.png";

export type RailSection = "messages" | "calls" | "contacts" | "files";

interface AppShellContextValue {
  railSection: RailSection;
  setRailSection: (section: RailSection) => void;
  isCompactViewport: boolean;
  avatar: string;
  username: string;
  displayName: string;
}

const AppShellContext = createContext<AppShellContextValue | null>(null);

export function useAppShell(): AppShellContextValue {
  const value = useContext(AppShellContext);
  if (!value) throw new Error("useAppShell must be used inside AppFrame.");
  return value;
}

const AccountMenuTriggerContext = createContext<(() => ReactNode) | null>(null);

export function AccountMenuSlot() {
  const renderTrigger = useContext(AccountMenuTriggerContext);
  return renderTrigger ? <>{renderTrigger()}</> : null;
}

function useMediaMatches(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [query]);

  return matches;
}

export function AppFrame({ children }: { children: ReactNode }) {
  const { user, signIn, signOut } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const isChatRoute = location.pathname.startsWith(ROUTES.chat);
  const isConversationRoute = location.pathname.startsWith(`${ROUTES.chat}/`);
  const isCompactViewport = useMediaMatches("(max-width: 1024px)");
  const [railSection, setRailSection] = useState<RailSection>("messages");
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuError, setMenuError] = useState("");
  const [switching, setSwitching] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const switchingFromUid = useRef<string | null>(null);
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const activeConversationId = useMemo(() => {
    if (!isConversationRoute) return "";
    const segment = location.pathname.slice(`${ROUTES.chat}/`.length).split("/")[0] ?? "";
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }, [isConversationRoute, location.pathname]);
  const activeConversationRef = useRef(activeConversationId);
  activeConversationRef.current = activeConversationId;

  useEffect(() => {
    if (!isAndroidNative()) return;
    const openChat = (rawId?: string | null) => {
      const targetId = typeof rawId === "string" && rawId.trim() ? rawId.trim() : window.__caduxPendingChatId?.trim();
      if (!targetId) return;
      delete window.__caduxPendingChatId;
      navigateRef.current(`${ROUTES.chat}/${targetId}`);
    };
    openChat();
    const onOpenChat = (event: Event) => {
      const detail = event instanceof CustomEvent && typeof event.detail === "string" ? event.detail : null;
      openChat(detail);
    };
    window.addEventListener("cadux:open-chat", onOpenChat);
    return () => window.removeEventListener("cadux:open-chat", onOpenChat);
  }, []);

  useEffect(() => {
    if (!isAndroidNative() || !activeConversationId) return;
    const clearVisibleNotification = () => {
      if (document.visibilityState === "visible") {
        void clearAndroidConversationNotification(activeConversationId);
      }
    };
    clearVisibleNotification();
    document.addEventListener("visibilitychange", clearVisibleNotification);
    return () => document.removeEventListener("visibilitychange", clearVisibleNotification);
  }, [activeConversationId]);

  useEffect(() => {
    if (!isAndroidNative() || !user?.uid || !user.refreshToken) return;
    if (firebaseWebConfig?.apiKey && firebaseWebConfig?.projectId) {
      void syncAndroidBackgroundCredentials({
        apiKey: firebaseWebConfig.apiKey,
        projectId: firebaseWebConfig.projectId,
        uid: user.uid,
        refreshToken: user.refreshToken,
      });
    }
  }, [user?.uid, user?.refreshToken]);

  useEffect(() => {
    if (!isAndroidNative() || !user) return;
    let active = true;
    const knownLastMessageIds = new Map<string, string>();
    const senderNameCache = new Map<string, string>();
    let seeded = false;

    void requestAndroidNotificationPermission();

    const resolveSenderName = async (senderId: string): Promise<string> => {
      const cached = senderNameCache.get(senderId);
      if (cached) return cached;
      try {
        const senderProfile = await getUserProfile(senderId);
        const resolved = senderProfile?.displayName?.trim()
          || (senderProfile?.username ? `@${senderProfile.username}` : "")
          || "Cadux";
        senderNameCache.set(senderId, resolved);
        return resolved;
      } catch {
        return "Cadux";
      }
    };

    const unsubscribe = subscribeConversations(user.uid, (conversations) => {
      if (!active) return;
      if (!seeded) {
        seeded = true;
        for (const conv of conversations) {
          if (conv.lastMessageId) {
            knownLastMessageIds.set(conv.id, conv.lastMessageId);
            void markAndroidLastNotifiedMessage(conv.id, conv.lastMessageId);
          }
        }
        return;
      }

      for (const conv of conversations) {
        const messageId = conv.lastMessageId;
        if (!messageId) continue;
        if (knownLastMessageIds.get(conv.id) === messageId) continue;
        knownLastMessageIds.set(conv.id, messageId);

        const incoming = Boolean(
          conv.lastMessageSenderId
          && conv.lastMessageSenderId !== user.uid
          && conv.lastMessageSenderId !== "deleted-account",
        );
        let muted = false;
        try {
          muted = localStorage.getItem(`cadux-muted-${user.uid}-${conv.id}`) === "1";
        } catch {
          muted = false;
        }
        const viewingNow = document.visibilityState === "visible" && activeConversationRef.current === conv.id;
        const previewText = conv.lastMessageText?.trim() ?? "";

        if (!incoming || muted || viewingNow || !previewText || previewText === "Message deleted") {
          void markAndroidLastNotifiedMessage(conv.id, messageId);
          continue;
        }

        const senderId = conv.lastMessageSenderId!;
        const isGroup = conv.kind === "group";
        const conversationTitle = conv.title?.trim() || "Group chat";
        void resolveSenderName(senderId).then((senderName) => {
          if (!active) return;
          void showAndroidMessageNotification({
            conversationId: conv.id,
            senderName,
            conversationTitle: isGroup ? conversationTitle : senderName,
            messageText: previewText,
            messageId,
            isGroup,
          });
        });
      }
    }, () => undefined);

    return () => {
      active = false;
      unsubscribe();
    };
  }, [user?.uid]);

  useEffect(() => {
    document.documentElement.classList.add("is-cadux-app");
    document.body.classList.add("is-cadux-app");
    const viewport = window.visualViewport;
    const syncViewportHeight = () => {
      if (!viewport) return;
      const keyboardLikelyOpen = viewport.height < window.innerHeight - 60;
      if (keyboardLikelyOpen) {
        document.documentElement.style.setProperty("--app-vvh", `${Math.round(viewport.height)}px`);
      } else {
        document.documentElement.style.removeProperty("--app-vvh");
      }
    };
    syncViewportHeight();
    viewport?.addEventListener("resize", syncViewportHeight);
    return () => {
      viewport?.removeEventListener("resize", syncViewportHeight);
      document.documentElement.style.removeProperty("--app-vvh");
      document.documentElement.classList.remove("is-cadux-app");
      document.body.classList.remove("is-cadux-app");
    };
  }, []);

  useEffect(() => {
    if (!switching || !user || !switchingFromUid.current || user.uid === switchingFromUid.current) return;
    switchingFromUid.current = null;
    setSwitching(false);
  }, [switching, user?.uid]);

  useEffect(() => {
    let cancelled = false;
    setProfile(null);
    if (!user) return () => { cancelled = true; };
    void getUserProfile(user.uid).then((value) => { if (!cancelled) setProfile(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [user]);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnPointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setMenuOpen(false); };
    document.addEventListener("pointerdown", closeOnPointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  async function switchAccount() {
    switchingFromUid.current = user?.uid ?? null;
    setSwitching(true);
    setMenuError("");
    setProfile(null);
    setMenuOpen(false);
    try {
      // Start the popup synchronously from the menu click. Signing out first
      // loses the browser's user-gesture activation and popup blockers reject it.
      await signIn();
    } catch {
      if (user) {
        try { setProfile(await getUserProfile(user.uid)); } catch { /* Keep private data cleared on recovery errors. */ }
      }
      setMenuError("Account switching was cancelled or failed. Your current account is still signed in.");
      setMenuOpen(true);
    } finally {
      switchingFromUid.current = null;
      setSwitching(false);
    }
  }

  async function leaveAccount() {
    setMenuError("");
    setProfile(null);
    try {
      await signOut();
      if (isAndroidNative()) {
        void clearAndroidBackgroundCredentials();
      }
      setMenuOpen(false);
    } catch {
      setMenuError("Cadux could not end this session. Try again or reload the page.");
    }
  }

  function selectRailSection(section: RailSection) {
    setRailSection(section);
    if (!isChatRoute) navigate(ROUTES.chat);
  }

  const username = profile?.username ? `@${profile.username}` : "Choose username in Settings";
  const displayName = profile?.displayName || user?.displayName || "Cadux account";
  const avatar = profile?.accountStatus === "deleted" ? "⚪" : profile?.profileAvatar ?? "🙂";

  const renderAccountMenu = () => (
    <div className="account-control" ref={menuRef}>
      <button
        className="app-user-avatar"
        type="button"
        onClick={() => { setMenuError(""); setMenuOpen((value) => !value); }}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="Account menu"
        aria-label="Open account menu"
      >
        {avatar}
      </button>
      {menuOpen && (
        <div className="account-menu-popover" role="menu" aria-label="Account menu">
          <div className="account-menu-identity">
            <span className="account-menu-avatar" aria-hidden="true">{avatar}</span>
            <span className="account-menu-identity-copy">
              <strong>{username}</strong>
              <span>Cadux account</span>
            </span>
          </div>
          <div className="account-menu-route-links">
            <NavLink className="account-menu-item" role="menuitem" to={ROUTES.profile} onClick={() => setMenuOpen(false)}><Icon name="users" />Profile</NavLink>
            <NavLink className="account-menu-item" role="menuitem" to={ROUTES.settings} onClick={() => setMenuOpen(false)}><Icon name="settings" />Settings</NavLink>
          </div>
          <AppThemeButton />
          <button className="account-menu-item" type="button" role="menuitem" onClick={() => void switchAccount()} disabled={switching}><Icon name="users" />{switching ? "Switching account…" : "Switch account"}</button>
          <Link className="account-menu-item" role="menuitem" to="/support/help" onClick={() => setMenuOpen(false)}><Icon name="info" />Help</Link>
          <button className="account-menu-item" type="button" role="menuitem" onClick={() => void leaveAccount()}><Icon name="arrow-left" />Sign out</button>
          {menuError && <p className="account-menu-error" role="alert">{menuError}</p>}
        </div>
      )}
    </div>
  );

  const shellValue = useMemo<AppShellContextValue>(() => ({
    railSection,
    setRailSection,
    isCompactViewport,
    avatar,
    username: profile?.username ?? "",
    displayName,
  }), [railSection, isCompactViewport, avatar, profile?.username, displayName]);

  return (
    <AppShellContext.Provider value={shellValue}>
      <AccountMenuTriggerContext.Provider value={renderAccountMenu}>
        <div className={`cadux-app${isConversationRoute ? " cadux-app--conversation" : ""}`}>
          <aside className="app-rail" aria-label="Application navigation">
            <Link
              className="app-rail-brand"
              to={ROUTES.chat}
              onClick={() => setRailSection("messages")}
              aria-label="Cadux messages"
              title="Cadux messages"
            >
              <img src={caduxLogo} alt="Cadux logo" />
            </Link>
            <nav className="app-rail-nav" aria-label="Messaging navigation">
              <button
                type="button"
                className={`app-rail-link${isChatRoute && railSection === "messages" ? " is-active" : ""}`}
                onClick={() => selectRailSection("messages")}
                aria-label="Messages"
                aria-current={isChatRoute && railSection === "messages" ? "page" : undefined}
                title="Messages"
                data-tooltip="Messages"
              >
                <Icon name="message" />
              </button>
              <button
                type="button"
                className={`app-rail-link${isChatRoute && railSection === "calls" ? " is-active" : ""}`}
                onClick={() => selectRailSection("calls")}
                aria-label="Calls"
                aria-current={isChatRoute && railSection === "calls" ? "page" : undefined}
                title="Calls"
                data-tooltip="Calls"
              >
                <Icon name="phone" />
              </button>
              <button
                type="button"
                className={`app-rail-link${isChatRoute && railSection === "contacts" ? " is-active" : ""}`}
                onClick={() => selectRailSection("contacts")}
                aria-label="Contacts"
                aria-current={isChatRoute && railSection === "contacts" ? "page" : undefined}
                title="Contacts"
                data-tooltip="Contacts"
              >
                <Icon name="users" />
              </button>
              <button
                type="button"
                className={`app-rail-link${isChatRoute && railSection === "files" ? " is-active" : ""}`}
                onClick={() => selectRailSection("files")}
                aria-label="Files"
                aria-current={isChatRoute && railSection === "files" ? "page" : undefined}
                title="Files"
                data-tooltip="Files"
              >
                <Icon name="file" />
              </button>
            </nav>
            <div className="app-rail-bottom">
              {!isCompactViewport && renderAccountMenu()}
            </div>
          </aside>
          <div className="app-workspace">
            <main className={`app-main${isChatRoute ? " app-main--chat" : ""}`} id="main">
              {switching ? <Spinner label="Switching accounts" /> : children}
            </main>
          </div>
        </div>
      </AccountMenuTriggerContext.Provider>
    </AppShellContext.Provider>
  );
}
