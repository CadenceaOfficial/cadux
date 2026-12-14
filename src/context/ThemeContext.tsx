import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ThemeName } from "../domain/models";
import { syncAndroidSystemTheme } from "../native/android";

interface ThemeContextValue {
  theme: ThemeName;
  setTheme: (theme: ThemeName) => void;
  resetToSystemTheme: () => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function initialTheme(): ThemeName {
  try {
    const saved = localStorage.getItem("cadux-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Continue with the browser preference when storage is unavailable.
  }
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeName>(initialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    metaTheme?.setAttribute("content", theme === "dark" ? "#0C0C0C" : "#FBF8F6");
    syncAndroidSystemTheme(theme);
    try {
      localStorage.setItem("cadux-theme", theme);
    } catch {
      // The theme still applies for this visit if storage is unavailable.
    }
  }, [theme]);

  const setTheme = useCallback((next: ThemeName) => setThemeState(next), []);
  const resetToSystemTheme = useCallback(() => {
    try {
      setThemeState(window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    } catch {
      setThemeState("dark");
    }
  }, []);
  const toggleTheme = useCallback(() => setThemeState((current) => current === "dark" ? "light" : "dark"), []);
  const value = useMemo(() => ({ theme, setTheme, resetToSystemTheme, toggleTheme }), [theme, setTheme, resetToSystemTheme, toggleTheme]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used inside ThemeProvider.");
  return value;
}
