import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "./Icon";

export interface EmojiDatasetEntry {
  unicode: string;
  label: string;
  group?: number;
  order?: number;
  tags?: string[];
  skins?: Array<{ unicode: string; tone?: number; label?: string }>;
}

export type SkinToneIndex = 0 | 1 | 2 | 3 | 4 | 5;

const SKIN_TONE_SWATCHES: Array<{ tone: SkinToneIndex; label: string; color: string }> = [
  { tone: 0, label: "Default skin tone", color: "#F6C945" },
  { tone: 1, label: "Light skin tone", color: "#FAD8B6" },
  { tone: 2, label: "Medium-light skin tone", color: "#E2BA95" },
  { tone: 3, label: "Medium skin tone", color: "#C68E5C" },
  { tone: 4, label: "Medium-dark skin tone", color: "#9C653D" },
  { tone: 5, label: "Dark skin tone", color: "#61412A" },
];

export const EMOJI_CATEGORIES = [
  { id: "recent", label: "Recent & Frequent", icon: "🕘" },
  { id: "0", label: "Smileys & Emotions", icon: "😀" },
  { id: "1", label: "People & Gestures", icon: "👋" },
  { id: "3", label: "Animals & Nature", icon: "🐾" },
  { id: "4", label: "Food & Drinks", icon: "🍕" },
  { id: "5", label: "Travel & Places", icon: "✈️" },
  { id: "6", label: "Activities & Sports", icon: "⚽" },
  { id: "7", label: "Objects", icon: "💡" },
  { id: "8", label: "Symbols", icon: "❤️" },
  { id: "9", label: "Flags", icon: "🏁" },
] as const;

export type EmojiCategoryId = typeof EMOJI_CATEGORIES[number]["id"];

const FALLBACK_POPULAR: EmojiDatasetEntry[] = [
  { unicode: "😀", label: "grinning face", group: 0, order: 1 },
  { unicode: "😄", label: "grinning face with smiling eyes", group: 0, order: 2 },
  { unicode: "😂", label: "face with tears of joy", group: 0, order: 3 },
  { unicode: "🙂", label: "slightly smiling face", group: 0, order: 4 },
  { unicode: "😊", label: "smiling face with smiling eyes", group: 0, order: 5 },
  { unicode: "😍", label: "smiling face with heart-eyes", group: 0, order: 6 },
  { unicode: "🥳", label: "partying face", group: 0, order: 7 },
  { unicode: "😎", label: "smiling face with sunglasses", group: 0, order: 8 },
  { unicode: "😭", label: "loudly crying face", group: 0, order: 9 },
  { unicode: "👍", label: "thumbs up", group: 1, order: 10 },
  { unicode: "🙏", label: "folded hands", group: 1, order: 11 },
  { unicode: "❤️", label: "red heart", group: 8, order: 12 },
  { unicode: "🔥", label: "fire", group: 3, order: 13 },
  { unicode: "✨", label: "sparkles", group: 6, order: 14 },
  { unicode: "🎉", label: "party popper", group: 6, order: 15 },
  { unicode: "☕", label: "hot beverage", group: 4, order: 16 },
];

interface EmojiUsageRecord {
  count: number;
  lastUsed: number;
}

const VALID_GROUPS = new Set([0, 1, 3, 4, 5, 6, 7, 8, 9]);
let cachedDataset: EmojiDatasetEntry[] | null = null;
let datasetLoadPromise: Promise<EmojiDatasetEntry[]> | null = null;

export async function loadEmojiDataset(): Promise<EmojiDatasetEntry[]> {
  if (cachedDataset) return cachedDataset;
  if (!datasetLoadPromise) {
    datasetLoadPromise = import("emojibase-data/en/compact.json").then((mod) => {
      const list = Array.isArray(mod.default) ? (mod.default as EmojiDatasetEntry[]) : [];
      cachedDataset = list
        .filter((entry) => typeof entry.unicode === "string" && typeof entry.group === "number" && VALID_GROUPS.has(entry.group))
        .sort((a, b) => (a.order ?? 99999) - (b.order ?? 99999));
      return cachedDataset;
    }).catch(() => FALLBACK_POPULAR);
  }
  return datasetLoadPromise;
}

function usageStorageKey(userId: string): string {
  return `cadux-emoji-usage-${userId || "anon"}`;
}

function skinToneStorageKey(userId: string): string {
  return `cadux-emoji-skin-${userId || "anon"}`;
}

function loadEmojiUsage(userId: string): Record<string, EmojiUsageRecord> {
  try {
    const raw = localStorage.getItem(usageStorageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, EmojiUsageRecord>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function recordEmojiUsage(userId: string, emoji: string): Record<string, EmojiUsageRecord> {
  const usage = loadEmojiUsage(userId);
  const current = usage[emoji] ?? { count: 0, lastUsed: 0 };
  usage[emoji] = { count: current.count + 1, lastUsed: Date.now() };
  const sortedEntries = Object.entries(usage)
    .sort((a, b) => b[1].lastUsed - a[1].lastUsed || b[1].count - a[1].count)
    .slice(0, 48);
  const compact = Object.fromEntries(sortedEntries);
  try {
    localStorage.setItem(usageStorageKey(userId), JSON.stringify(compact));
  } catch {
    // Ignore storage unavailability.
  }
  return compact;
}

function loadSavedSkinTone(userId: string): SkinToneIndex {
  try {
    const val = Number(localStorage.getItem(skinToneStorageKey(userId)));
    if (val >= 0 && val <= 5 && Number.isInteger(val)) return val as SkinToneIndex;
  } catch {
    // Ignore storage unavailability.
  }
  return 0;
}

export function resolveEmojiWithSkinTone(entry: EmojiDatasetEntry, tone: SkinToneIndex): string {
  if (tone === 0 || !entry.skins?.length) return entry.unicode;
  return entry.skins[tone - 1]?.unicode ?? entry.unicode;
}

interface EmojiPickerProps {
  userId: string;
  onSelect: (emoji: string) => void;
}

export function EmojiPicker({ userId, onSelect }: EmojiPickerProps) {
  const [dataset, setDataset] = useState<EmojiDatasetEntry[]>(() => cachedDataset ?? FALLBACK_POPULAR);
  const [search, setSearch] = useState("");
  const [activeCategory, setActiveCategory] = useState<EmojiCategoryId>("0");
  const [skinTone, setSkinTone] = useState<SkinToneIndex>(() => loadSavedSkinTone(userId));
  const [usage, setUsage] = useState<Record<string, EmojiUsageRecord>>(() => loadEmojiUsage(userId));
  const [skinMenuEntry, setSkinMenuEntry] = useState<EmojiDatasetEntry | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    void loadEmojiDataset().then((items) => {
      if (active) setDataset(items);
    });
    return () => { active = false; };
  }, []);

  const frequentEmojis = useMemo<EmojiDatasetEntry[]>(() => {
    const entries = Object.entries(usage);
    if (!entries.length) return [];
    const byUnicode = new Map<string, EmojiDatasetEntry>();
    for (const item of dataset) {
      byUnicode.set(item.unicode, item);
      for (const skin of item.skins ?? []) {
        byUnicode.set(skin.unicode, { ...item, unicode: skin.unicode, skins: undefined });
      }
    }
    return entries
      .sort((a, b) => (b[1].count - a[1].count) || (b[1].lastUsed - a[1].lastUsed))
      .slice(0, 24)
      .map(([unicode]) => byUnicode.get(unicode) ?? { unicode, label: unicode });
  }, [usage, dataset]);

  const searchResults = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return [];
    return dataset
      .filter((item) => {
        if (item.label.toLowerCase().includes(term)) return true;
        return item.tags?.some((tag) => tag.toLowerCase().includes(term)) ?? false;
      })
      .slice(0, 120);
  }, [dataset, search]);

  const categoryItems = useMemo(() => {
    if (search.trim()) return searchResults;
    if (activeCategory === "recent") return frequentEmojis.length ? frequentEmojis : FALLBACK_POPULAR;
    const groupNumber = Number(activeCategory);
    return dataset.filter((item) => item.group === groupNumber);
  }, [activeCategory, dataset, frequentEmojis, search, searchResults]);

  function selectSkinTone(tone: SkinToneIndex) {
    setSkinTone(tone);
    try {
      localStorage.setItem(skinToneStorageKey(userId), String(tone));
    } catch {
      // Ignore storage unavailability.
    }
  }

  function pickEmoji(emoji: string) {
    setSkinMenuEntry(null);
    setUsage(recordEmojiUsage(userId, emoji));
    onSelect(emoji);
  }

  function changeCategory(categoryId: EmojiCategoryId) {
    setActiveCategory(categoryId);
    setSkinMenuEntry(null);
    if (gridRef.current) gridRef.current.scrollTop = 0;
  }

  const activeCategoryMeta = EMOJI_CATEGORIES.find((item) => item.id === activeCategory);

  return (
    <div className="composer-emoji-popover" role="dialog" aria-label="Choose an emoji">
      <div className="emoji-picker-top">
        <label className="emoji-picker-search">
          <Icon name="search" />
          <span className="sr-only">Search emojis</span>
          <input
            type="search"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setSkinMenuEntry(null);
            }}
            placeholder="Search emojis…"
            aria-label="Search emojis"
          />
          {search && (
            <button
              type="button"
              className="emoji-picker-search-clear"
              onClick={() => setSearch("")}
              aria-label="Clear emoji search"
            >
              <Icon name="close" />
            </button>
          )}
        </label>
        <div className="emoji-skin-bar" role="radiogroup" aria-label="Emoji skin tone">
          {SKIN_TONE_SWATCHES.map((swatch) => (
            <button
              key={swatch.tone}
              type="button"
              role="radio"
              aria-checked={skinTone === swatch.tone}
              aria-label={swatch.label}
              title={swatch.label}
              className={`emoji-skin-swatch${skinTone === swatch.tone ? " is-selected" : ""}`}
              style={{ backgroundColor: swatch.color }}
              onClick={() => selectSkinTone(swatch.tone)}
            />
          ))}
        </div>
      </div>

      {!search.trim() && (
        <div className="emoji-category-tabs" role="tablist" aria-label="Emoji categories">
          {EMOJI_CATEGORIES.map((category) => (
            <button
              key={category.id}
              type="button"
              role="tab"
              aria-selected={activeCategory === category.id}
              aria-label={category.label}
              title={category.label}
              className={`emoji-category-tab${activeCategory === category.id ? " is-active" : ""}`}
              onClick={() => changeCategory(category.id)}
            >
              <span aria-hidden="true">{category.icon}</span>
            </button>
          ))}
        </div>
      )}

      <div className="emoji-picker-section-title">
        <span>{search.trim() ? `Search results (${categoryItems.length})` : activeCategoryMeta?.label ?? "Emojis"}</span>
        {!search.trim() && activeCategory !== "recent" && frequentEmojis.length > 0 && (
          <span className="emoji-picker-count">{categoryItems.length}</span>
        )}
      </div>

      {skinMenuEntry && skinMenuEntry.skins?.length && (
        <div className="emoji-skin-variant-tray" role="group" aria-label={`Skin tones for ${skinMenuEntry.label}`}>
          <button
            type="button"
            className="composer-emoji-option"
            onClick={() => pickEmoji(skinMenuEntry.unicode)}
            aria-label={skinMenuEntry.label}
          >
            {skinMenuEntry.unicode}
          </button>
          {skinMenuEntry.skins.map((variant) => (
            <button
              key={variant.unicode}
              type="button"
              className="composer-emoji-option"
              onClick={() => pickEmoji(variant.unicode)}
              aria-label={variant.label ?? skinMenuEntry.label}
            >
              {variant.unicode}
            </button>
          ))}
        </div>
      )}

      <div className="emoji-picker-grid" ref={gridRef} role="grid" aria-label="Emoji grid">
        {!search.trim() && activeCategory === "0" && frequentEmojis.length > 0 && (
          <>
            <div className="emoji-grid-subheading">Recent &amp; frequently used</div>
            {frequentEmojis.slice(0, 12).map((item) => (
              <button
                key={`recent-${item.unicode}`}
                type="button"
                className="composer-emoji-option"
                onClick={() => pickEmoji(item.unicode)}
                aria-label={`Insert ${item.label}`}
                title={item.label}
              >
                {item.unicode}
              </button>
            ))}
            <div className="emoji-grid-subheading">Smileys &amp; emotions</div>
          </>
        )}

        {categoryItems.map((entry) => {
          const displayed = resolveEmojiWithSkinTone(entry, skinTone);
          return (
            <button
              key={entry.unicode}
              type="button"
              className="composer-emoji-option"
              onClick={() => pickEmoji(displayed)}
              onContextMenu={(event) => {
                if (entry.skins?.length) {
                  event.preventDefault();
                  setSkinMenuEntry(entry);
                }
              }}
              aria-label={`Insert ${entry.label}`}
              title={entry.skins?.length ? `${entry.label} (right-click for skin tones)` : entry.label}
            >
              {displayed}
            </button>
          );
        })}

        {categoryItems.length === 0 && (
          <p className="emoji-picker-empty">No emojis match "{search.trim()}".</p>
        )}
      </div>
    </div>
  );
}
