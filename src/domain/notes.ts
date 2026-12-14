export const NOTE_MAX_LENGTH = 120;

export const NOTE_COLORS = [
  {
    id: "obsidian",
    label: "Espresso",
    background: "#25201e",
    text: "#faf6f2",
    border: "rgba(255, 255, 255, 0.16)",
    swatch: "#2e2825",
  },
  {
    id: "terracotta",
    label: "Terracotta",
    background: "#8a3c29",
    text: "#fff8f5",
    border: "rgba(255, 248, 245, 0.24)",
    swatch: "#9e4631",
  },
  {
    id: "cream",
    label: "Cream",
    background: "#f3ebe3",
    text: "#241b17",
    border: "rgba(36, 27, 23, 0.18)",
    swatch: "#f3ebe3",
  },
  {
    id: "sage",
    label: "Sage",
    background: "#2c4f45",
    text: "#f2fbf7",
    border: "rgba(242, 251, 247, 0.22)",
    swatch: "#356154",
  },
  {
    id: "cobalt",
    label: "Slate Blue",
    background: "#293b5f",
    text: "#f4f8ff",
    border: "rgba(244, 248, 255, 0.22)",
    swatch: "#334975",
  },
  {
    id: "plum",
    label: "Plum",
    background: "#542d4c",
    text: "#fcf3fa",
    border: "rgba(252, 243, 250, 0.22)",
    swatch: "#67375d",
  },
  {
    id: "amber",
    label: "Amber",
    background: "#734b19",
    text: "#fff9ef",
    border: "rgba(255, 249, 239, 0.22)",
    swatch: "#88591e",
  },
] as const;

export type NoteColorId = (typeof NOTE_COLORS)[number]["id"];
export type NoteColorOption = (typeof NOTE_COLORS)[number];

export const DEFAULT_NOTE_COLOR: NoteColorId = "obsidian";

export const NOTE_SUGGESTIONS = [
  "Good morning!",
  "Hello everyone!",
  "Anyone up for a chat?",
  "Having a great day!",
  "What's everyone doing?",
  "Just listening to music.",
] as const;

export function isNoteColorId(value: unknown): value is NoteColorId {
  return typeof value === "string" && NOTE_COLORS.some((item) => item.id === value);
}

export function getNoteColorOption(color: string | undefined): NoteColorOption {
  return NOTE_COLORS.find((item) => item.id === color) ?? NOTE_COLORS[0];
}

export function normalizeNoteText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function noteValidationError(text: string): string | null {
  const normalized = normalizeNoteText(text);
  if (!normalized) return "Enter a note before sharing.";
  if (normalized.length > NOTE_MAX_LENGTH) return `Notes can be up to ${NOTE_MAX_LENGTH} characters.`;
  return null;
}
