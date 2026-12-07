import { useState } from "react";
import { useAuth } from "../context/AuthContext";
import { useTheme } from "../context/ThemeContext";
import { saveTheme } from "../firebase/firestore";
import { Icon } from "./Icon";

export function AppThemeButton({ compact = false }: { compact?: boolean }) {
  const { user, accountStatus } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [error, setError] = useState("");
  const nextTheme = theme === "dark" ? "light" : "dark";

  async function changeTheme() {
    setError("");
    toggleTheme();
    if (!user || accountStatus !== "active") return;
    try {
      await saveTheme(user.uid, nextTheme);
    } catch {
      setError("Theme changed on this device, but Cadux could not save it to your account.");
    }
  }

  return (
    <span className="app-theme-control">
      <button
        className={`theme-button${compact ? " theme-button--compact" : ""}`}
        type="button"
        onClick={() => void changeTheme()}
        aria-label={`Switch to ${nextTheme} theme`}
        title={`Switch to ${nextTheme} theme`}
      >
        <Icon name={theme === "dark" ? "sun" : "moon"} />
        {!compact && <span>{theme === "dark" ? "Light theme" : "Dark theme"}</span>}
      </button>
      {error && <span className="theme-sync-error" role="status">{error}</span>}
    </span>
  );
}
