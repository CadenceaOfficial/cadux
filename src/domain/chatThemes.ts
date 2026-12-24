import type { CSSProperties } from "react";
import type { ThemeName } from "./models";

export type ChatThemeId =
  | "default"
  | "graphite"
  | "rose"
  | "ocean"
  | "amber"
  | "emerald"
  | "violet";

export interface ChatThemeModePalette {
  backdrop: string;
  orbA: string;
  orbB: string;
  surface: string;
  surfaceStrong: string;
  line: string;
  field: string;
  ownBg: string;
  ownBorder: string;
  ownText: string;
  peerBg: string;
  peerBorder: string;
  peerText: string;
  accent: string;
  accentText: string;
  dayBg: string;
}

export interface ChatThemePreset {
  id: ChatThemeId;
  label: string;
  subtitle: string;
  swatchPrimary: string;
  swatchSecondary: string;
  swatchAccent: string;
  dark: ChatThemeModePalette;
  light: ChatThemeModePalette;
}

export const CHAT_THEME_PRESETS: readonly ChatThemePreset[] = [
  {
    id: "default",
    label: "Classic Cadux",
    subtitle: "Original theme",
    swatchPrimary: "#52170B",
    swatchSecondary: "#E35336",
    swatchAccent: "#F2613F",
    dark: {
      backdrop: "var(--bg)",
      orbA: "transparent",
      orbB: "transparent",
      surface: "var(--surface)",
      surfaceStrong: "var(--surface-2)",
      line: "var(--line)",
      field: "var(--bg)",
      ownBg: "#52170B",
      ownBorder: "#52170B",
      ownText: "#ffffff",
      peerBg: "#E35336",
      peerBorder: "#E35336",
      peerText: "#ffffff",
      accent: "var(--accent)",
      accentText: "var(--accent-text)",
      dayBg: "var(--surface)",
    },
    light: {
      backdrop: "var(--bg)",
      orbA: "transparent",
      orbB: "transparent",
      surface: "var(--surface)",
      surfaceStrong: "var(--surface-2)",
      line: "var(--line)",
      field: "var(--bg)",
      ownBg: "#52170B",
      ownBorder: "#52170B",
      ownText: "#ffffff",
      peerBg: "#E35336",
      peerBorder: "#E35336",
      peerText: "#ffffff",
      accent: "var(--accent)",
      accentText: "var(--accent-text)",
      dayBg: "var(--surface)",
    },
  },
  {
    id: "graphite",
    label: "Obsidian Glass",
    subtitle: "Smoked slate mist",
    swatchPrimary: "#2B313B",
    swatchSecondary: "#4C5667",
    swatchAccent: "#94A3B8",
    dark: {
      backdrop: "linear-gradient(155deg, #0D1014 0%, #151920 52%, #0B0D11 100%)",
      orbA: "radial-gradient(68% 55% at 88% 12%, rgba(148, 163, 184, 0.22) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(100, 116, 139, 0.20) 0%, transparent 74%)",
      surface: "rgba(21, 25, 32, 0.68)",
      surfaceStrong: "rgba(32, 38, 48, 0.78)",
      line: "rgba(226, 232, 240, 0.14)",
      field: "rgba(13, 16, 20, 0.56)",
      ownBg: "linear-gradient(145deg, rgba(66, 75, 92, 0.82), rgba(43, 49, 59, 0.88))",
      ownBorder: "rgba(203, 213, 225, 0.26)",
      ownText: "#F8FAFC",
      peerBg: "rgba(255, 255, 255, 0.10)",
      peerBorder: "rgba(255, 255, 255, 0.20)",
      peerText: "#F1F5F9",
      accent: "#94A3B8",
      accentText: "#CBD5E1",
      dayBg: "rgba(30, 36, 46, 0.72)",
    },
    light: {
      backdrop: "linear-gradient(155deg, #EEF2F7 0%, #E2E8F0 52%, #F1F5F9 100%)",
      orbA: "radial-gradient(68% 55% at 88% 12%, rgba(100, 116, 139, 0.24) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(71, 85, 105, 0.18) 0%, transparent 74%)",
      surface: "rgba(248, 250, 252, 0.74)",
      surfaceStrong: "rgba(255, 255, 255, 0.84)",
      line: "rgba(15, 23, 42, 0.12)",
      field: "rgba(255, 255, 255, 0.76)",
      ownBg: "linear-gradient(145deg, rgba(51, 65, 85, 0.92), rgba(30, 41, 59, 0.95))",
      ownBorder: "rgba(148, 163, 184, 0.34)",
      ownText: "#FFFFFF",
      peerBg: "rgba(255, 255, 255, 0.72)",
      peerBorder: "rgba(15, 23, 42, 0.14)",
      peerText: "#0F172A",
      accent: "#475569",
      accentText: "#334155",
      dayBg: "rgba(255, 255, 255, 0.76)",
    },
  },
  {
    id: "rose",
    label: "Rose Silk",
    subtitle: "Blush pink glass",
    swatchPrimary: "#8B2452",
    swatchSecondary: "#E05A8E",
    swatchAccent: "#F48FB1",
    dark: {
      backdrop: "linear-gradient(155deg, #1A0B14 0%, #27101D 52%, #130810 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(244, 114, 182, 0.28) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(190, 24, 93, 0.24) 0%, transparent 74%)",
      surface: "rgba(38, 16, 29, 0.68)",
      surfaceStrong: "rgba(56, 24, 42, 0.78)",
      line: "rgba(251, 207, 232, 0.16)",
      field: "rgba(22, 9, 17, 0.56)",
      ownBg: "linear-gradient(145deg, rgba(190, 42, 108, 0.84), rgba(136, 26, 76, 0.88))",
      ownBorder: "rgba(249, 168, 212, 0.34)",
      ownText: "#FFF5F9",
      peerBg: "rgba(255, 232, 243, 0.11)",
      peerBorder: "rgba(251, 207, 232, 0.22)",
      peerText: "#FDF2F8",
      accent: "#F472B6",
      accentText: "#F9A8D4",
      dayBg: "rgba(48, 20, 36, 0.72)",
    },
    light: {
      backdrop: "linear-gradient(155deg, #FFF1F6 0%, #FCE2EC 52%, #FFF7FA 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(236, 72, 153, 0.22) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(244, 114, 182, 0.20) 0%, transparent 74%)",
      surface: "rgba(255, 246, 250, 0.76)",
      surfaceStrong: "rgba(255, 255, 255, 0.86)",
      line: "rgba(157, 23, 77, 0.14)",
      field: "rgba(255, 255, 255, 0.78)",
      ownBg: "linear-gradient(145deg, rgba(190, 24, 93, 0.90), rgba(157, 23, 77, 0.94))",
      ownBorder: "rgba(244, 114, 182, 0.38)",
      ownText: "#FFFFFF",
      peerBg: "rgba(255, 255, 255, 0.74)",
      peerBorder: "rgba(157, 23, 77, 0.15)",
      peerText: "#4A102B",
      accent: "#DB2777",
      accentText: "#9D174D",
      dayBg: "rgba(255, 255, 255, 0.78)",
    },
  },
  {
    id: "ocean",
    label: "Cerulean Glass",
    subtitle: "Crisp coastal blue",
    swatchPrimary: "#124E78",
    swatchSecondary: "#2F80B9",
    swatchAccent: "#67C8FF",
    dark: {
      backdrop: "linear-gradient(155deg, #071624 0%, #0D2235 52%, #06101B 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(56, 189, 248, 0.26) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(14, 116, 144, 0.26) 0%, transparent 74%)",
      surface: "rgba(12, 31, 49, 0.68)",
      surfaceStrong: "rgba(19, 47, 72, 0.78)",
      line: "rgba(186, 230, 253, 0.16)",
      field: "rgba(7, 19, 31, 0.58)",
      ownBg: "linear-gradient(145deg, rgba(14, 116, 178, 0.84), rgba(12, 74, 118, 0.90))",
      ownBorder: "rgba(125, 211, 252, 0.34)",
      ownText: "#F0F9FF",
      peerBg: "rgba(224, 242, 254, 0.10)",
      peerBorder: "rgba(186, 230, 253, 0.22)",
      peerText: "#E0F2FE",
      accent: "#38BDF8",
      accentText: "#7DD3FC",
      dayBg: "rgba(16, 40, 62, 0.72)",
    },
    light: {
      backdrop: "linear-gradient(155deg, #EEF7FF 0%, #DCEEFB 52%, #F5FAFF 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(14, 165, 233, 0.22) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(56, 189, 248, 0.20) 0%, transparent 74%)",
      surface: "rgba(244, 250, 255, 0.76)",
      surfaceStrong: "rgba(255, 255, 255, 0.86)",
      line: "rgba(12, 74, 110, 0.13)",
      field: "rgba(255, 255, 255, 0.78)",
      ownBg: "linear-gradient(145deg, rgba(3, 105, 161, 0.92), rgba(7, 89, 133, 0.96))",
      ownBorder: "rgba(56, 189, 248, 0.38)",
      ownText: "#FFFFFF",
      peerBg: "rgba(255, 255, 255, 0.76)",
      peerBorder: "rgba(12, 74, 110, 0.14)",
      peerText: "#0C2D48",
      accent: "#0284C7",
      accentText: "#0369A1",
      dayBg: "rgba(255, 255, 255, 0.80)",
    },
  },
  {
    id: "amber",
    label: "Solar Amber",
    subtitle: "Warm golden halo",
    swatchPrimary: "#874D0B",
    swatchSecondary: "#DA8A1B",
    swatchAccent: "#FFC44D",
    dark: {
      backdrop: "linear-gradient(155deg, #171006 0%, #241908 52%, #110B04 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(251, 191, 36, 0.26) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(217, 119, 6, 0.24) 0%, transparent 74%)",
      surface: "rgba(34, 24, 9, 0.68)",
      surfaceStrong: "rgba(52, 36, 14, 0.78)",
      line: "rgba(253, 230, 138, 0.16)",
      field: "rgba(19, 13, 5, 0.58)",
      ownBg: "linear-gradient(145deg, rgba(180, 108, 12, 0.86), rgba(132, 74, 8, 0.90))",
      ownBorder: "rgba(252, 211, 77, 0.34)",
      ownText: "#FFFBEB",
      peerBg: "rgba(254, 243, 199, 0.11)",
      peerBorder: "rgba(253, 230, 138, 0.22)",
      peerText: "#FEF3C7",
      accent: "#FBBF24",
      accentText: "#FCD34D",
      dayBg: "rgba(44, 30, 12, 0.72)",
    },
    light: {
      backdrop: "linear-gradient(155deg, #FFF9EB 0%, #FCEFCC 52%, #FFFDF5 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(245, 158, 11, 0.24) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(251, 191, 36, 0.22) 0%, transparent 74%)",
      surface: "rgba(255, 250, 236, 0.76)",
      surfaceStrong: "rgba(255, 255, 255, 0.86)",
      line: "rgba(146, 64, 14, 0.14)",
      field: "rgba(255, 255, 255, 0.78)",
      ownBg: "linear-gradient(145deg, rgba(180, 83, 9, 0.92), rgba(146, 64, 14, 0.96))",
      ownBorder: "rgba(245, 158, 11, 0.40)",
      ownText: "#FFFFFF",
      peerBg: "rgba(255, 255, 255, 0.76)",
      peerBorder: "rgba(146, 64, 14, 0.15)",
      peerText: "#451A03",
      accent: "#D97706",
      accentText: "#92400E",
      dayBg: "rgba(255, 255, 255, 0.80)",
    },
  },
  {
    id: "emerald",
    label: "Emerald Mist",
    subtitle: "Cool forest glass",
    swatchPrimary: "#115E49",
    swatchSecondary: "#1D9774",
    swatchAccent: "#5EEAD4",
    dark: {
      backdrop: "linear-gradient(155deg, #071914 0%, #0D2720 52%, #05120E 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(52, 211, 153, 0.24) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(16, 185, 129, 0.22) 0%, transparent 74%)",
      surface: "rgba(12, 36, 29, 0.68)",
      surfaceStrong: "rgba(18, 52, 42, 0.78)",
      line: "rgba(167, 243, 208, 0.16)",
      field: "rgba(7, 22, 17, 0.58)",
      ownBg: "linear-gradient(145deg, rgba(16, 132, 98, 0.86), rgba(10, 92, 68, 0.90))",
      ownBorder: "rgba(110, 231, 183, 0.34)",
      ownText: "#ECFDF5",
      peerBg: "rgba(209, 250, 229, 0.10)",
      peerBorder: "rgba(167, 243, 208, 0.22)",
      peerText: "#D1FAE5",
      accent: "#34D399",
      accentText: "#6EE7B7",
      dayBg: "rgba(16, 46, 37, 0.72)",
    },
    light: {
      backdrop: "linear-gradient(155deg, #ECFDF7 0%, #D7F5EA 52%, #F4FCF9 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(16, 185, 129, 0.20) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(52, 211, 153, 0.18) 0%, transparent 74%)",
      surface: "rgba(242, 253, 249, 0.76)",
      surfaceStrong: "rgba(255, 255, 255, 0.86)",
      line: "rgba(6, 95, 70, 0.13)",
      field: "rgba(255, 255, 255, 0.78)",
      ownBg: "linear-gradient(145deg, rgba(5, 122, 85, 0.92), rgba(4, 108, 78, 0.96))",
      ownBorder: "rgba(52, 211, 153, 0.38)",
      ownText: "#FFFFFF",
      peerBg: "rgba(255, 255, 255, 0.76)",
      peerBorder: "rgba(6, 95, 70, 0.14)",
      peerText: "#064E3B",
      accent: "#059669",
      accentText: "#065F46",
      dayBg: "rgba(255, 255, 255, 0.80)",
    },
  },
  {
    id: "violet",
    label: "Twilight Violet",
    subtitle: "Plum dusk sheen",
    swatchPrimary: "#4A216D",
    swatchSecondary: "#8B5CF6",
    swatchAccent: "#C4B5FD",
    dark: {
      backdrop: "linear-gradient(155deg, #130B1E 0%, #1E1130 52%, #0E0817 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(167, 139, 250, 0.26) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(124, 58, 237, 0.24) 0%, transparent 74%)",
      surface: "rgba(29, 17, 46, 0.68)",
      surfaceStrong: "rgba(44, 26, 68, 0.78)",
      line: "rgba(221, 214, 254, 0.16)",
      field: "rgba(17, 10, 28, 0.58)",
      ownBg: "linear-gradient(145deg, rgba(124, 58, 237, 0.82), rgba(91, 33, 182, 0.88))",
      ownBorder: "rgba(196, 181, 253, 0.34)",
      ownText: "#F5F3FF",
      peerBg: "rgba(237, 233, 254, 0.11)",
      peerBorder: "rgba(221, 214, 254, 0.22)",
      peerText: "#EDE9FE",
      accent: "#A78BFA",
      accentText: "#C4B5FD",
      dayBg: "rgba(38, 22, 60, 0.72)",
    },
    light: {
      backdrop: "linear-gradient(155deg, #F5F2FF 0%, #EAE2FE 52%, #FAF8FF 100%)",
      orbA: "radial-gradient(70% 56% at 88% 12%, rgba(139, 92, 246, 0.20) 0%, transparent 72%)",
      orbB: "radial-gradient(72% 58% at 14% 86%, rgba(167, 139, 250, 0.18) 0%, transparent 74%)",
      surface: "rgba(248, 245, 255, 0.76)",
      surfaceStrong: "rgba(255, 255, 255, 0.86)",
      line: "rgba(91, 33, 182, 0.13)",
      field: "rgba(255, 255, 255, 0.78)",
      ownBg: "linear-gradient(145deg, rgba(109, 40, 217, 0.90), rgba(91, 33, 182, 0.95))",
      ownBorder: "rgba(167, 139, 250, 0.38)",
      ownText: "#FFFFFF",
      peerBg: "rgba(255, 255, 255, 0.76)",
      peerBorder: "rgba(91, 33, 182, 0.14)",
      peerText: "#2E1065",
      accent: "#7C3AED",
      accentText: "#5B21B6",
      dayBg: "rgba(255, 255, 255, 0.80)",
    },
  },
];

const CHAT_THEME_MAP = new Map<ChatThemeId, ChatThemePreset>(
  CHAT_THEME_PRESETS.map((preset) => [preset.id, preset]),
);

const CHAT_THEME_STORAGE_PREFIX = "cadux:chat-theme:v1";

export function isValidChatThemeId(value: string | null | undefined): value is ChatThemeId {
  return Boolean(value && CHAT_THEME_MAP.has(value as ChatThemeId));
}

export function getChatThemePreset(id: ChatThemeId | null | undefined): ChatThemePreset {
  return (id && CHAT_THEME_MAP.get(id)) || CHAT_THEME_PRESETS[0];
}

export function chatThemeStorageKey(userId: string, conversationId: string): string {
  return `${CHAT_THEME_STORAGE_PREFIX}:${userId.trim()}:${conversationId.trim()}`;
}

export function loadConversationChatTheme(userId: string, conversationId: string): ChatThemeId {
  if (!userId.trim() || !conversationId.trim()) return "default";
  try {
    const raw = window.localStorage.getItem(chatThemeStorageKey(userId, conversationId));
    return isValidChatThemeId(raw) ? raw : "default";
  } catch {
    return "default";
  }
}

export function saveConversationChatTheme(
  userId: string,
  conversationId: string,
  themeId: ChatThemeId,
): void {
  if (!userId.trim() || !conversationId.trim()) return;
  try {
    const key = chatThemeStorageKey(userId, conversationId);
    if (themeId === "default") {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, themeId);
    }
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
}

export function getChatThemeCssVars(
  themeId: ChatThemeId,
  appTheme: ThemeName,
): CSSProperties | undefined {
  if (themeId === "default") return undefined;
  const preset = getChatThemePreset(themeId);
  const palette = appTheme === "light" ? preset.light : preset.dark;
  return {
    "--chat-glass-backdrop": palette.backdrop,
    "--chat-glass-orb-a": palette.orbA,
    "--chat-glass-orb-b": palette.orbB,
    "--chat-glass-surface": palette.surface,
    "--chat-glass-surface-strong": palette.surfaceStrong,
    "--chat-glass-line": palette.line,
    "--chat-glass-field": palette.field,
    "--chat-glass-own-bg": palette.ownBg,
    "--chat-glass-own-border": palette.ownBorder,
    "--chat-glass-own-text": palette.ownText,
    "--chat-glass-peer-bg": palette.peerBg,
    "--chat-glass-peer-border": palette.peerBorder,
    "--chat-glass-peer-text": palette.peerText,
    "--chat-glass-accent": palette.accent,
    "--chat-glass-accent-text": palette.accentText,
    "--chat-glass-day-bg": palette.dayBg,
  } as CSSProperties;
}
