import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Timestamp } from "firebase/firestore";
import { CaduxNotesSection } from "../../src/components/CaduxNotes";
import { CaduxLoader } from "../../src/components/CaduxLoader";
import {
  DEFAULT_NOTE_COLOR,
  NOTE_COLORS,
  NOTE_MAX_LENGTH,
  getNoteColorOption,
  isNoteColorId,
  normalizeNoteText,
  noteValidationError,
} from "../../src/domain/notes";
import type { UserNote } from "../../src/domain/models";

function makeNote(userId: string, text: string, color = DEFAULT_NOTE_COLOR): UserNote {
  const stamp = Timestamp.fromMillis(1_760_000_000_000);
  return {
    id: userId,
    userId,
    text,
    color,
    createdAt: stamp,
    expiresAt: Timestamp.fromMillis(stamp.toMillis() + 16 * 60 * 60 * 1000),
    updatedAt: stamp,
  };
}

describe("Cadux Notes domain validation", () => {
  it("normalizes whitespace and validates length and non-empty notes", () => {
    expect(normalizeNoteText("  Hello\n  world!  ")).toBe("Hello world!");
    expect(noteValidationError("   \n  ")).toBe("Enter a note before sharing.");
    expect(noteValidationError("a".repeat(NOTE_MAX_LENGTH + 1))).toBe(`Notes can be up to ${NOTE_MAX_LENGTH} characters.`);
    expect(noteValidationError("Good morning!")).toBeNull();
  });

  it("recognizes valid color options and falls back safely", () => {
    for (const option of NOTE_COLORS) {
      expect(isNoteColorId(option.id)).toBe(true);
      expect(getNoteColorOption(option.id)).toEqual(option);
    }
    expect(isNoteColorId("neon-green")).toBe(false);
    expect(getNoteColorOption("invalid-color").id).toBe(DEFAULT_NOTE_COLOR);
  });
});

describe("CaduxNotesSection UI", () => {
  it("opens note composer with live preview, color selection, edit, and delete", async () => {
    const user = userEvent.setup();
    const onSaveNote = vi.fn(async () => undefined);
    const onDeleteNote = vi.fn(async () => undefined);
    const onOpenConversation = vi.fn();

    const { rerender } = render(
      <CaduxNotesSection
        currentUserId="user-a"
        currentUserAvatar="🦊"
        peers={[
          { uid: "user-b", name: "Bob", username: "bob", avatar: "🐳", conversationId: "dm_ab" },
        ]}
        notesByUser={{
          "user-b": makeNote("user-b", "Anyone up for coffee?", "sage"),
        }}
        onSaveNote={onSaveNote}
        onDeleteNote={onDeleteNote}
        onOpenConversation={onOpenConversation}
      />,
    );

    expect(screen.getByRole("region", { name: "Cadux Notes" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Cadux Notes" })).toBeNull();
    expect(screen.getByText("Anyone up for coffee?")).toBeInTheDocument();

    // View connected user's note and jump to conversation
    await user.click(screen.getByRole("button", { name: /Bob's note/i }));
    const viewer = screen.getByRole("dialog", { name: "Bob" });
    expect(within(viewer).getByText("Anyone up for coffee?")).toBeInTheDocument();
    await user.click(within(viewer).getByRole("button", { name: "Open chat" }));
    expect(onOpenConversation).toHaveBeenCalledWith("dm_ab");

    // Create own note with custom bubble color
    await user.click(screen.getByRole("button", { name: "Add your Cadux note" }));
    const dialog = screen.getByRole("dialog", { name: "Share a note" });
    const textarea = within(dialog).getByLabelText("Message");
    await user.type(textarea, "Just listening to music.");
    await user.click(within(dialog).getByRole("radio", { name: "Terracotta" }));
    expect(within(dialog).getByLabelText("Note preview")).toHaveTextContent("Just listening to music.");
    await user.click(within(dialog).getByRole("button", { name: "Share note" }));

    expect(onSaveNote).toHaveBeenCalledWith("Just listening to music.", "terracotta");

    // Edit & delete own published note
    rerender(
      <CaduxNotesSection
        currentUserId="user-a"
        currentUserAvatar="🦊"
        peers={[]}
        notesByUser={{
          "user-a": makeNote("user-a", "Just listening to music.", "terracotta"),
        }}
        onSaveNote={onSaveNote}
        onDeleteNote={onDeleteNote}
        onOpenConversation={onOpenConversation}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Your note: Just listening to music\./i }));
    const editDialog = screen.getByRole("dialog", { name: "Edit your note" });
    await user.click(within(editDialog).getByRole("button", { name: "Delete note" }));
    expect(onDeleteNote).toHaveBeenCalledTimes(1);
  });
});

describe("CaduxLoader", () => {
  it("renders the transparent Cadux PNG logo with an accessible label", () => {
    render(<CaduxLoader label="Checking your Cadux account" fullScreen />);
    const status = screen.getByRole("status", { name: "Checking your Cadux account" });
    const img = status.querySelector("img.cadux-loading-logo") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toMatch(/cadux-logo/);
    expect(screen.getByText("Checking your Cadux account")).toHaveClass("sr-only");
  });
});
