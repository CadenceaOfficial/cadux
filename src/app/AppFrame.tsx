import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { AppThemeButton } from "../components/AppThemeButton";
import { Icon } from "../components/Icon";
import { Spinner } from "../components/Spinner";
import { getUserProfile } from "../firebase/firestore";
import type { UserProfile } from "../domain/models";
import { ROUTES } from "../routes";
import caduxLogo from "../../assets/cadux-logo.png";

export function AppFrame({ children }: { children: ReactNode }) {
  const { user, signIn, signOut } = useAuth();
  const location = useLocation();
  const isConversationRoute = location.pathname.startsWith(`${ROUTES.chat}/`);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuError, setMenuError] = useState("");
  const [switching, setSwitching] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const switchingFromUid = useRef<string | null>(null);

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
      setMenuOpen(false);
    } catch {
      setMenuError("Cadux could not end this session. Try again or reload the page.");
    }
  }

  const username = profile?.username ? `@${profile.username}` : "Choose username in Settings";
  const avatar = profile?.accountStatus === "deleted" ? "⚪" : profile?.profileAvatar ?? "🙂";

  return (
    <div className={`cadux-app${isConversationRoute ? " cadux-app--conversation" : ""}`}>
      <aside className="app-rail" aria-label="Application navigation">
        <Link className="app-rail-brand" to={ROUTES.home} aria-label="Cadux home"><img src={caduxLogo} alt="Cadux logo" /></Link>
        <nav className="app-rail-nav" aria-label="Messaging navigation">
          <NavLink to={ROUTES.chat} className={({ isActive }) => `app-rail-link${isActive ? " is-active" : ""}`} aria-label="Messages" title="Messages"><Icon name="message" /></NavLink>
          <NavLink to={ROUTES.profile} className={({ isActive }) => `app-rail-link${isActive ? " is-active" : ""}`} aria-label="Profile" title="Profile"><Icon name="users" /></NavLink>
          <NavLink to={ROUTES.settings} className={({ isActive }) => `app-rail-link${isActive ? " is-active" : ""}`} aria-label="Settings" title="Settings"><Icon name="settings" /></NavLink>
        </nav>
      </aside>
      <div className="app-workspace">
        {!isConversationRoute && <header className={`app-topbar${location.pathname === ROUTES.chat ? " is-chat-dashboard" : ""}`}>
          <Link className="app-topbar-home" to={ROUTES.home} aria-label="Cadux home"><img src={caduxLogo} alt="Cadux logo" /></Link>
          <span className="app-topbar-label">MESSAGING</span>
          <div className="app-topbar-actions">
            <AppThemeButton compact />
            <div className="account-control" ref={menuRef}>
              <button className="app-user-avatar" type="button" onClick={() => { setMenuError(""); setMenuOpen((value) => !value); }} aria-haspopup="menu" aria-expanded={menuOpen} title="Account menu" aria-label="Open account menu">{avatar}</button>
              {menuOpen && <div className="account-menu-popover" role="menu" aria-label="Account menu">
                <div className="account-menu-identity"><span className="account-menu-avatar" aria-hidden="true">{avatar}</span><span className="account-menu-identity-copy"><strong>{username}</strong><span>Cadux account</span></span></div>
                <div className="account-menu-route-links">
                  <NavLink className="account-menu-item" role="menuitem" to={ROUTES.profile} onClick={() => setMenuOpen(false)}><Icon name="users" />Profile</NavLink>
                  <NavLink className="account-menu-item" role="menuitem" to={ROUTES.settings} onClick={() => setMenuOpen(false)}><Icon name="settings" />Settings</NavLink>
                </div>
                <button className="account-menu-item" type="button" role="menuitem" onClick={() => void switchAccount()} disabled={switching}><Icon name="users" />{switching ? "Switching account…" : "Switch account"}</button>
                <Link className="account-menu-item" role="menuitem" to="/support/help" onClick={() => setMenuOpen(false)}><Icon name="info" />Help</Link>
                <button className="account-menu-item" type="button" role="menuitem" onClick={() => void leaveAccount()}><Icon name="arrow-left" />Sign out</button>
                {menuError && <p className="account-menu-error" role="alert">{menuError}</p>}
              </div>}
            </div>
          </div>
        </header>}
        <main className={`app-main${location.pathname.startsWith(ROUTES.chat) ? " app-main--chat" : ""}`} id="main">{switching ? <Spinner label="Switching accounts" /> : children}</main>
      </div>
    </div>
  );
}
