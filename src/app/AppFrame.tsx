import { Link, NavLink, useLocation } from "react-router-dom";
import type { ReactNode } from "react";
import { useAuth } from "../context/AuthContext";
import { AppThemeButton } from "../components/AppThemeButton";
import { Icon } from "../components/Icon";
import { ROUTES } from "../routes";

function CaduxMark() {
  return <svg className="app-brand-mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9.5" fill="#cdef6f" /><path d="M21.7 10.7a7 7 0 1 0 0 10.6" fill="none" stroke="#0a0a0d" strokeWidth="3.1" strokeLinecap="round" /><circle cx="22.7" cy="16" r="1.7" fill="#0a0a0d" /></svg>;
}

export function AppFrame({ children }: { children: ReactNode }) {
  const { user, signOut } = useAuth();
  const location = useLocation();
  const initials = (user?.displayName ?? user?.email ?? "C").trim().slice(0, 1).toUpperCase();

  return (
    <div className="cadux-app">
      <aside className="app-rail" aria-label="Application navigation">
        <Link className="app-rail-brand" to={ROUTES.home} aria-label="Cadux home"><CaduxMark /></Link>
        <nav className="app-rail-nav" aria-label="Messaging navigation">
          <NavLink to={ROUTES.chat} className={({ isActive }) => `app-rail-link${isActive ? " is-active" : ""}`} aria-label="Messages" title="Messages"><Icon name="message" /></NavLink>
          <NavLink to={ROUTES.profile} className={({ isActive }) => `app-rail-link${isActive ? " is-active" : ""}`} aria-label="Profile" title="Profile"><Icon name="users" /></NavLink>
          <NavLink to={ROUTES.settings} className={({ isActive }) => `app-rail-link${isActive ? " is-active" : ""}`} aria-label="Settings" title="Settings"><Icon name="settings" /></NavLink>
        </nav>
        <div className="app-rail-bottom">
          <AppThemeButton compact />
          <button className="app-user-avatar" type="button" onClick={() => void signOut()} title="Sign out" aria-label={`Sign out ${user?.displayName ?? "of Cadux"}`}>{initials}</button>
        </div>
      </aside>
      <div className="app-workspace">
        <header className="app-topbar">
          <Link className="app-topbar-home" to={ROUTES.home}>Cadux</Link>
          <span className="app-topbar-label">MESSAGING</span>
          <div className="app-topbar-actions">
            <span className="app-account-label">{user?.displayName ?? user?.email}</span>
            <button className="app-signout" type="button" onClick={() => void signOut()}>Sign out</button>
          </div>
        </header>
        <main className={`app-main${location.pathname.startsWith(ROUTES.chat) ? " app-main--chat" : ""}`} id="main">{children}</main>
      </div>
    </div>
  );
}
