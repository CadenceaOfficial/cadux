import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ThemeProvider, useTheme } from "../../src/context/ThemeContext";

function ThemeProbe() {
  const { theme, toggleTheme, setTheme, setAccountTheme, getThemeChangeVersion } = useTheme();
  return <>
    <button type="button" onClick={toggleTheme}>{theme}</button>
    <button type="button" onClick={() => {
      const requestedVersion = getThemeChangeVersion();
      setTheme("light");
      setAccountTheme("dark", requestedVersion);
    }}>Choose light during account-theme load</button>
  </>;
}

describe("theme preference", () => {
  it("uses the system preference when no saved preference exists", () => {
    render(<ThemeProvider><ThemeProbe /></ThemeProvider>);
    expect(screen.getByRole("button", { name: "light" })).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });

  it("restores a saved theme and stores changes", () => {
    localStorage.setItem("cadux-theme", "dark");
    render(<ThemeProvider><ThemeProbe /></ThemeProvider>);
    expect(screen.getByRole("button", { name: "dark" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "dark" }));
    expect(screen.getByRole("button", { name: "light" })).toBeInTheDocument();
    expect(localStorage.getItem("cadux-theme")).toBe("light");
  });

  it("keeps a user-selected theme when an earlier account-theme read resolves later", () => {
    localStorage.setItem("cadux-theme", "dark");
    render(<ThemeProvider><ThemeProbe /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Choose light during account-theme load" }));
    expect(screen.getByRole("button", { name: "light" })).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });
});
