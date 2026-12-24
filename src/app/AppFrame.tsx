import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { doc, getDoc } from "firebase/firestore";
import { useAuth } from "../context/AuthContext";
import { extractGoogleProfileInfo } from "../firebase/auth";
import { isValidGooglePhotoUrl } from "../domain/avatars";
import { Icon } from "../components/Icon";
import { CaduxLoader } from "../components/CaduxLoader";
import { CaduxTestModeBanner } from "../components/CaduxTestModeBanner";
import { AvatarBadge } from "../components/AvatarBadge";
import { useMediaMatches } from "../hooks/useMediaMatches";
import {
  getUserProfile,
  getUserSettings,
  subscribeConversations,
  subscribeUserProfile,
} from "../firebase/firestore";
import { requireFirestore } from "../firebase/client";
import type { Conversation, UserProfile } from "../domain/models";
import { ROUTES } from "../routes";
import {
  clearAndroidConversationNotification,
  isAndroidNative,
  markAndroidLastNotifiedMessage,
  showAndroidMessageNotification,
  syncAndroidBackupSchedule,
  syncAndroidNotificationPreferences,
} from "../native/android";
import { loadBackupScheduleConfig, loadLocalBackupStatus, saveBackupScheduleConfig } from "../backup/archiveStore";
import { computeNextBackupMs, detectDeviceTimezone } from "../backup/backupScheduler";
import { runChatBackup } from "../backup/backupEngine";
import { getValidDriveAccessToken } from "../backup/googleDriveAuth";
import {
  evaluateConversationNotification,
  formatNotificationPreview,
  isLocallyMuted,
  listLocallyMutedConversations,
  loadNotifiedMessageMap,
  loadNotificationPreferences,
  persistNotifiedMessageMap,
  registerCurrentDevicePushToken,
  saveLocalConversationMute,
  saveLocalNotificationPreferences,
  unregisterCurrentDevicePushToken,
  type NotificationPreferences,
} from "../notifications/messageNotifications";
import { computeAccountMenuPosition, type AccountMenuPosition } from "../domain/accountMenuPosition";
import caduxLogo from "../../assets/cadux-logo.png";

export type RailSection = "messages" | "calls" | "contacts" | "story";

interface InAppNotificationBanner {
  id: string;
  conversationId: string;
  title: string;
  body: string;
  senderProfile: UserProfile | null;
  groupLabel?: string;
}

interface AppShellContextValue {
  railSection: RailSection;
  setRailSection: (section: RailSection) => void;
  showStoryComingSoon: () => void;
  isCompactViewport: boolean;
  avatar: string;
  profile: UserProfile | null;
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

export function dispatchNotificationPreferencesChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("cadux:notif-prefs-changed"));
  }
}

export function AppFrame({ children }: { children: ReactNode }) {
  const { user, accountStatus, isOnline, signIn, signOut } = useAuth();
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
  const [banners, setBanners] = useState<InAppNotificationBanner[]>([]);
  const [storyNotice, setStoryNotice] = useState(false);
  const storyNoticeTimer = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const [menuPosition, setMenuPosition] = useState<AccountMenuPosition | null>(null);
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
    if (typeof window === "undefined") return;
    const openChat = (rawDetail?: unknown) => {
      let rawId: string | null = null;
      let focusComposer = false;
      if (typeof rawDetail === "string") {
        rawId = rawDetail;
      } else if (rawDetail && typeof rawDetail === "object") {
        const record = rawDetail as { conversationId?: unknown; focusComposer?: unknown };
        if (typeof record.conversationId === "string") rawId = record.conversationId;
        focusComposer = record.focusComposer === true;
      }
      const targetId = rawId?.trim() || window.__caduxPendingChatId?.trim() || "";
      if (!targetId) return;
      const shouldFocus = focusComposer || window.__caduxFocusComposerChatId === targetId;
      delete window.__caduxPendingChatId;
      if (shouldFocus) {
        window.__caduxFocusComposerChatId = targetId;
      }
      navigateRef.current(`${ROUTES.chat}/${targetId}`);
      if (shouldFocus) {
        window.dispatchEvent(new CustomEvent("cadux:focus-composer", { detail: targetId }));
        requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent("cadux:focus-composer", { detail: targetId }));
        });
      }
    };
    if (isAndroidNative()) {
      openChat();
    }
    const onOpenChat = (event: Event) => {
      const custom = event as CustomEvent;
      openChat(custom.detail);
    };
    window.addEventListener("cadux:open-chat", onOpenChat);
    return () => window.removeEventListener("cadux:open-chat", onOpenChat);
  }, []);

  useEffect(() => {
    if (!activeConversationId) return;
    setBanners((current) => current.filter((item) => item.conversationId !== activeConversationId));
    if (!isAndroidNative()) return;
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
    if (!user || accountStatus !== "active") {
      setBanners([]);
      return;
    }
    let active = true;
    const baseline = loadNotifiedMessageMap(user.uid);
    let hasBaseline = baseline.seeded;
    const notifiedMap: Record<string, string> = { ...baseline.map };
    let prefs: NotificationPreferences = loadNotificationPreferences(user.uid);
    const senderProfileCache = new Map<string, UserProfile | null>();

    const syncNativePrefs = () => {
      if (!isAndroidNative()) return;
      void syncAndroidNotificationPreferences({
        notificationsEnabled: prefs.notificationsEnabled,
        showMessagePreview: prefs.showMessagePreview,
        mutedConversationIds: listLocallyMutedConversations(user.uid),
      });
    };

    syncNativePrefs();

    const loadRemotePrefs = async () => {
      try {
        const remote = await getUserSettings(user.uid);
        if (!active || !remote) return;
        prefs = {
          notificationsEnabled: remote.notificationsEnabled !== false,
          inAppNotifications: remote.inAppNotifications !== false,
          showMessagePreview: remote.showMessagePreview !== false,
        };
        saveLocalNotificationPreferences(user.uid, prefs);
        syncNativePrefs();
      } catch {
        // Keep local preferences when offline or mocked.
      }
    };

    void loadRemotePrefs();

    const onPrefsChanged = () => {
      prefs = loadNotificationPreferences(user.uid);
      syncNativePrefs();
    };
    window.addEventListener("cadux:notif-prefs-changed", onPrefsChanged);

    let backupInFlight = false;
    const syncAndCheckScheduledBackup = async () => {
      if (!active || backupInFlight) return;
      const currentTz = detectDeviceTimezone();
      const schedule = loadBackupScheduleConfig(user.uid);
      const effectiveSchedule = schedule.timezone !== currentTz
        ? { ...schedule, timezone: currentTz }
        : schedule;
      if (schedule.timezone !== currentTz) {
        saveBackupScheduleConfig(user.uid, effectiveSchedule);
      }
      const nextDueMs = computeNextBackupMs(effectiveSchedule);
      if (isAndroidNative()) {
        void syncAndroidBackupSchedule({
          ...effectiveSchedule,
          nextRunAtMs: nextDueMs,
          caduxUid: user.uid,
        });
      }
      if (!effectiveSchedule.enabled) return;

      const localStatus = loadLocalBackupStatus(user.uid);
      const lastSuccessMs = localStatus.lastSuccessfulBackupMs ?? 0;
      const dueWindowMs = computeNextBackupMs(effectiveSchedule, Math.max(0, lastSuccessMs || Date.now() - 86_400_000));
      if (!dueWindowMs || Date.now() < dueWindowMs) return;

      const token = await getValidDriveAccessToken(user.uid);
      if (!token || !active) return;

      backupInFlight = true;
      try {
        await runChatBackup({
          uid: user.uid,
          incrementalOnly: true,
          autoArchiveEnabled: effectiveSchedule.autoArchiveEnabled,
        });
      } catch {
        // Retry on next scheduled window or manual run; failure recorded in backup status.
      } finally {
        backupInFlight = false;
      }
    };
    void syncAndCheckScheduledBackup();
    const backupTimer = window.setInterval(() => {
      void syncAndCheckScheduledBackup();
    }, 60_000);

    const resolveSenderProfile = async (senderId: string): Promise<UserProfile | null> => {
      if (senderProfileCache.has(senderId)) return senderProfileCache.get(senderId) ?? null;
      try {
        const loaded = await getUserProfile(senderId);
        senderProfileCache.set(senderId, loaded);
        return loaded;
      } catch {
        return null;
      }
    };

    const isConversationNotificationSuppressedRemotely = async (conversationId: string): Promise<boolean> => {
      if (isLocallyMuted(user.uid, conversationId)) return true;
      try {
        const snap = await getDoc(doc(requireFirestore(), "conversations", conversationId, "memberState", user.uid));
        if (!snap.exists()) return false;
        const data = snap.data() as { muted?: boolean; locked?: boolean; deletedAt?: unknown };
        if (data.muted === true || data.locked === true || data.deletedAt != null) {
          if (data.muted === true) {
            saveLocalConversationMute(user.uid, conversationId, true);
            syncNativePrefs();
          }
          return true;
        }
        return false;
      } catch {
        return true;
      }
    };

    const readConversationState = async (conversationId: string): Promise<{ lastReadMessageId: string | null; muted: boolean; locked: boolean; deleted: boolean }> => {
      try {
        const snap = await getDoc(doc(requireFirestore(), "conversations", conversationId, "memberState", user.uid));
        if (!snap.exists()) return { lastReadMessageId: null, muted: false, locked: false, deleted: false };
        const data = snap.data() as { lastReadMessageId?: string | null; muted?: boolean; locked?: boolean; deletedAt?: unknown };
        return {
          lastReadMessageId: data.lastReadMessageId ?? null,
          locked: data.locked === true,
          deleted: data.deletedAt != null,
          muted: data.muted === true,
        };
      } catch {
        return { lastReadMessageId: null, muted: false, locked: false, deleted: false };
      }
    };

    const handleConversationsSnapshot = async (conversations: Array<Conversation & { id: string }>) => {
      if (!active) return;

      const needsStateLookup = hasBaseline && conversations.some(
        (conv) => Boolean(conv.lastMessageId && notifiedMap[conv.id] !== conv.lastMessageId && conv.lastMessageSenderId !== user.uid),
      );
      const stateById = new Map<string, { lastReadMessageId: string | null; muted: boolean; locked: boolean; deleted: boolean }>();
      if (needsStateLookup) {
        await Promise.all(conversations.map(async (conv) => {
          if (!conv.lastMessageId || notifiedMap[conv.id] === conv.lastMessageId || conv.lastMessageSenderId === user.uid) return;
          stateById.set(conv.id, await readConversationState(conv.id));
        }));
      }

      if (!active) return;
      let mapChanged = false;

      for (const conv of conversations) {
        const messageId = conv.lastMessageId;
        if (!messageId) continue;

        const remoteState = stateById.get(conv.id);
        if (remoteState?.locked || remoteState?.deleted) {
          notifiedMap[conv.id] = messageId;
          mapChanged = true;
          if (isAndroidNative()) void markAndroidLastNotifiedMessage(conv.id, messageId);
          continue;
        }
        const decision = evaluateConversationNotification({
          userId: user.uid,
          conversation: conv,
          viewState: remoteState
            ? {
                lastReadMessageId: remoteState.lastReadMessageId,
                lastReadAt: null,
                locked: false,
                deletedAt: null,
                loaded: true,
                muted: remoteState.muted,
                nicknames: {},
                hiddenMessageIds: [],
              }
            : undefined,
          activeConversationId: activeConversationRef.current,
          visibilityState: document.visibilityState,
          preferences: prefs,
          notifiedMap,
          hasBaseline,
          localMuted: isLocallyMuted(user.uid, conv.id),
        });

        if (decision.shouldMarkHandled) {
          if (notifiedMap[conv.id] !== messageId) {
            notifiedMap[conv.id] = messageId;
            mapChanged = true;
          }
          if (isAndroidNative()) {
            void markAndroidLastNotifiedMessage(conv.id, messageId);
          }
        }

        if (!decision.shouldNotify) continue;

        const senderId = conv.lastMessageSenderId!;
        const isGroup = conv.kind === "group";
        const conversationTitle = conv.title?.trim() || "Group chat";
        const preview = formatNotificationPreview(conv.lastMessageText ?? "", prefs.showMessagePreview);

        void Promise.all([
          resolveSenderProfile(senderId),
          isConversationNotificationSuppressedRemotely(conv.id),
        ]).then(([senderProfile, mutedRemotely]) => {
          if (!active || mutedRemotely) return;
          if (document.visibilityState === "visible" && activeConversationRef.current === conv.id) return;

          const senderName = senderProfile?.displayName?.trim()
            || (senderProfile?.username ? `@${senderProfile.username}` : "")
            || "Cadux";
          const displayTitle = isGroup ? `${conversationTitle} · ${senderName}` : senderName;

          if (isAndroidNative()) {
            void showAndroidMessageNotification({
              conversationId: conv.id,
              senderName,
              conversationTitle: isGroup ? conversationTitle : senderName,
              messageText: preview,
              messageId,
              isGroup,
            });
          } else if (
            typeof Notification !== "undefined"
            && Notification.permission === "granted"
            && (document.visibilityState !== "visible" || !document.hasFocus())
          ) {
            try {
              const webNotif = new Notification(displayTitle, {
                body: preview,
                tag: `cadux-${conv.id}`,
                icon: caduxLogo,
              });
              webNotif.onclick = () => {
                try {
                  window.focus();
                } catch {
                  // Ignore browser focus restrictions.
                }
                navigateRef.current(`${ROUTES.chat}/${conv.id}`);
                webNotif.close();
              };
            } catch {
              // Ignore environments disallowing Notification constructor directly.
            }
          }

          if (prefs.inAppNotifications && document.visibilityState === "visible" && activeConversationRef.current !== conv.id) {
            const bannerId = `${conv.id}:${messageId}`;
            setBanners((current) => {
              const deduped = current.filter((item) => item.conversationId !== conv.id && item.id !== bannerId);
              return [
                ...deduped.slice(-2),
                {
                  id: bannerId,
                  conversationId: conv.id,
                  title: displayTitle,
                  body: preview,
                  senderProfile,
                  groupLabel: isGroup ? conversationTitle.slice(0, 2).toUpperCase() : undefined,
                },
              ];
            });
            window.setTimeout(() => {
              if (!active) return;
              setBanners((current) => current.filter((item) => item.id !== bannerId));
            }, 5200);
          }
        });
      }

      if (!hasBaseline) {
        hasBaseline = true;
        mapChanged = true;
      }
      if (mapChanged) {
        persistNotifiedMessageMap(user.uid, notifiedMap);
      }
    };

    const unsubscribe = subscribeConversations(
      user.uid,
      (conversations) => { void handleConversationsSnapshot(conversations); },
      () => undefined,
    );

    return () => {
      active = false;
      window.removeEventListener("cadux:notif-prefs-changed", onPrefsChanged);
      window.clearInterval(backupTimer);
      unsubscribe();
    };
  }, [user?.uid, accountStatus]);

  useEffect(() => {
    document.documentElement.classList.add("is-cadux-app");
    document.body.classList.add("is-cadux-app");
    const viewport = window.visualViewport;
    let wasKeyboardOpen = false;
    const syncViewportHeight = () => {
      if (!viewport) return;
      const keyboardLikelyOpen = viewport.height < window.innerHeight - 60;
      if (keyboardLikelyOpen) {
        document.documentElement.style.setProperty("--app-vvh", `${Math.round(viewport.height)}px`);
        if (!wasKeyboardOpen) {
          window.dispatchEvent(new CustomEvent("cadux:keyboard-opened"));
        }
      } else {
        document.documentElement.style.removeProperty("--app-vvh");
      }
      wasKeyboardOpen = keyboardLikelyOpen;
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
    setProfile(null);
    if (!user) return undefined;
    return subscribeUserProfile(user.uid, setProfile, () => undefined);
  }, [user?.uid]);

  const updateMenuPosition = useCallback(() => {
    if (!menuOpen || !menuTriggerRef.current || typeof window === "undefined") return;
    const anchor = menuTriggerRef.current.getBoundingClientRect();
    const popoverRect = menuPopoverRef.current?.getBoundingClientRect();
    const measuredWidth = popoverRect && popoverRect.width > 0 ? popoverRect.width : (isCompactViewport ? 276 : 290);
    const measuredHeight = popoverRect && popoverRect.height > 0 ? popoverRect.height : 320;
    const computed = computeAccountMenuPosition({
      anchor: {
        left: anchor.left,
        top: anchor.top,
        right: anchor.right,
        bottom: anchor.bottom,
        width: anchor.width,
        height: anchor.height,
      },
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      menuWidth: measuredWidth,
      menuHeight: measuredHeight,
      compactViewport: isCompactViewport,
    });
    setMenuPosition(computed);
  }, [isCompactViewport, menuOpen]);

  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuPosition(null);
      return;
    }
    updateMenuPosition();
    const rafId = typeof window !== "undefined" ? window.requestAnimationFrame(updateMenuPosition) : 0;
    const onResizeOrScroll = () => updateMenuPosition();
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && menuPopoverRef.current) {
      observer = new ResizeObserver(onResizeOrScroll);
      observer.observe(menuPopoverRef.current);
    }
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
      observer?.disconnect();
    };
  }, [menuOpen, updateMenuPosition]);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !menuPopoverRef.current?.contains(target)) {
        setMenuOpen(false);
      }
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
    const previousUid = user?.uid ?? null;
    switchingFromUid.current = previousUid;
    setSwitching(true);
    setMenuError("");
    setProfile(null);
    setMenuOpen(false);
    try {
      await unregisterCurrentDevicePushToken(previousUid).catch(() => undefined);
      await signIn();
    } catch {
      if (user) {
        void registerCurrentDevicePushToken(user.uid).catch(() => undefined);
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
      setMenuOpen(false);
    } catch {
      setMenuError("Cadux could not end this session. Try again or reload the page.");
    }
  }

  function selectRailSection(section: RailSection) {
    setRailSection(section);
    if (section === "story") {
      showStoryComingSoon();
    }
    if (!isChatRoute) navigate(ROUTES.chat);
  }

  function showStoryComingSoon() {
    setStoryNotice(true);
    if (storyNoticeTimer.current !== null) window.clearTimeout(storyNoticeTimer.current);
    storyNoticeTimer.current = window.setTimeout(() => setStoryNotice(false), 3200);
  }

  useEffect(() => () => {
    if (storyNoticeTimer.current !== null) window.clearTimeout(storyNoticeTimer.current);
  }, []);

  const username = profile?.username ? `@${profile.username}` : "Choose username in Settings";
  const displayName = profile?.displayName || user?.displayName || "Cadux account";
  const avatar = profile?.accountStatus === "deleted" ? "⚪" : profile?.profileAvatar ?? "🙂";
  const googlePhotoUrl = isValidGooglePhotoUrl(profile?.googlePhotoUrl)
    ? profile.googlePhotoUrl
    : extractGoogleProfileInfo(user).photoUrl ?? "";
  const preferGoogleHeaderPhoto = Boolean(googlePhotoUrl) && profile?.accountStatus !== "deleted";

  const accountPopover = menuOpen ? (
    <div
      ref={menuPopoverRef}
      className="account-menu-popover is-fixed-portal"
      role="menu"
      aria-label="Account menu"
      style={menuPosition ? {
        left: `${menuPosition.left}px`,
        top: `${menuPosition.top}px`,
        width: `${menuPosition.width}px`,
        maxHeight: `${menuPosition.maxHeight}px`,
      } as CSSProperties : undefined}
    >
      <div className="account-menu-identity">
        <AvatarBadge className="account-menu-avatar" profile={profile} emoji={avatar} />
        <span className="account-menu-identity-copy">
          <strong>{username}</strong>
          <span>Cadux account</span>
        </span>
      </div>
      <div className="account-menu-route-links">
        <NavLink className="account-menu-item" role="menuitem" to={ROUTES.profile} onClick={() => setMenuOpen(false)}><Icon name="users" />Profile</NavLink>
        <NavLink className="account-menu-item" role="menuitem" to={ROUTES.settings} onClick={() => setMenuOpen(false)}><Icon name="settings" />Settings</NavLink>
      </div>
      <button className="account-menu-item" type="button" role="menuitem" onClick={() => void switchAccount()} disabled={switching}><Icon name="users" />{switching ? "Switching account…" : "Switch account"}</button>
      <Link className="account-menu-item" role="menuitem" to="/support/help" onClick={() => setMenuOpen(false)}><Icon name="info" />Help</Link>
      <button className="account-menu-item" type="button" role="menuitem" onClick={() => void leaveAccount()}><Icon name="arrow-left" />Sign out</button>
      {menuError && <p className="account-menu-error" role="alert">{menuError}</p>}
    </div>
  ) : null;

  const renderAccountMenu = () => (
    <div className="account-control" ref={menuRef}>
      <button
        ref={menuTriggerRef}
        className="app-user-avatar"
        type="button"
        onClick={() => { setMenuError(""); setMenuOpen((value) => !value); }}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="Account menu"
        aria-label="Open account menu"
      >
        <AvatarBadge
          profile={preferGoogleHeaderPhoto ? null : profile}
          avatarSource={preferGoogleHeaderPhoto ? "google" : undefined}
          googlePhotoUrl={preferGoogleHeaderPhoto ? googlePhotoUrl : undefined}
          emoji={avatar}
        />
      </button>
      {accountPopover && (typeof document !== "undefined" ? createPortal(accountPopover, document.body) : accountPopover)}
    </div>
  );

  const shellValue = useMemo<AppShellContextValue>(() => ({
    railSection,
    setRailSection,
    showStoryComingSoon,
    isCompactViewport,
    avatar,
    profile,
    username: profile?.username ?? "",
    displayName,
  }), [railSection, isCompactViewport, avatar, profile, displayName]);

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
                className={`app-rail-link${isChatRoute && railSection === "story" ? " is-active" : ""}`}
                onClick={() => selectRailSection("story")}
                aria-label="Story"
                aria-current={isChatRoute && railSection === "story" ? "page" : undefined}
                title="Story"
                data-tooltip="Story"
              >
                <Icon name="story" />
              </button>
            </nav>
            <div className="app-rail-bottom">
              {!isCompactViewport && renderAccountMenu()}
            </div>
          </aside>
          <div className="app-workspace">
            <CaduxTestModeBanner compact />
            {!isOnline && (
              <div className="cadux-offline-banner" role="status" aria-live="polite">
                <Icon name="wifi" />
                <span>Offline — messages will sync when reconnected.</span>
              </div>
            )}
            <main className={`app-main${isChatRoute ? " app-main--chat" : ""}`} id="main">
              {switching ? <CaduxLoader label="Switching accounts" /> : children}
            </main>
            {banners.length > 0 && (
              <div className="cadux-notif-stack" aria-live="polite" aria-label="Incoming message notifications">
                {banners.map((banner) => (
                  <div key={banner.id} className="cadux-notif-toast" role="status">
                    <button
                      type="button"
                      className="cadux-notif-toast-main"
                      onClick={() => {
                        setBanners((current) => current.filter((item) => item.id !== banner.id));
                        setRailSection("messages");
                        navigate(`${ROUTES.chat}/${banner.conversationId}`);
                      }}
                    >
                      <AvatarBadge
                        className={`cadux-notif-avatar${banner.groupLabel ? " is-group" : ""}`}
                        profile={banner.senderProfile}
                        groupLabel={banner.groupLabel}
                      />
                      <span className="cadux-notif-copy">
                        <strong>{banner.title}</strong>
                        <span>{banner.body}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="cadux-notif-dismiss"
                      aria-label="Dismiss notification"
                      onClick={() => setBanners((current) => current.filter((item) => item.id !== banner.id))}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {storyNotice && (
              <div className="chat-action-toast cadux-story-toast" role="status" aria-live="polite">
                <Icon name="story" />
                <span>Stories are coming in a future update.</span>
              </div>
            )}
          </div>
        </div>
      </AccountMenuTriggerContext.Provider>
    </AppShellContext.Provider>
  );
}
