import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { Icon } from "./Icon";
import { AvatarBadge } from "./AvatarBadge";
import {
  DEFAULT_NOTE_COLOR,
  NOTE_COLORS,
  NOTE_MAX_LENGTH,
  NOTE_SUGGESTIONS,
  getNoteColorOption,
  normalizeNoteText,
  noteValidationError,
  type NoteColorId,
} from "../domain/notes";
import type { UserNote, UserProfile } from "../domain/models";

export interface ConnectedNotePeer {
  uid: string;
  name: string;
  username?: string;
  avatar: string;
  profile?: Partial<Pick<UserProfile, "profileAvatar" | "avatarSource" | "googlePhotoUrl" | "accountStatus">> | null;
  conversationId?: string;
}

interface CaduxNotesSectionProps {
  currentUserId: string;
  currentUserAvatar: string;
  currentUserProfile?: Partial<Pick<UserProfile, "profileAvatar" | "avatarSource" | "googlePhotoUrl" | "accountStatus">> | null;
  peers: ConnectedNotePeer[];
  notesByUser: Record<string, UserNote>;
  notesError?: string;
  onSaveNote: (text: string, color: NoteColorId) => Promise<void>;
  onDeleteNote: () => Promise<void>;
  onOpenConversation: (conversationId: string) => void;
}

function bubbleVars(colorId: NoteColorId): CSSProperties {
  const palette = getNoteColorOption(colorId);
  return {
    "--note-bg": palette.background,
    "--note-fg": palette.text,
    "--note-border": palette.border,
  } as CSSProperties;
}

function formatNoteTimestamp(note: UserNote | undefined): string {
  const millis = note?.updatedAt?.toMillis?.() ?? note?.createdAt?.toMillis?.();
  if (!millis) return "Just now";
  return new Date(millis).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function CaduxNotesSection({
  currentUserId,
  currentUserAvatar,
  currentUserProfile = null,
  peers,
  notesByUser,
  notesError = "",
  onSaveNote,
  onDeleteNote,
  onOpenConversation,
}: CaduxNotesSectionProps) {
  const ownNote = notesByUser[currentUserId] ?? null;
  const [composerOpen, setComposerOpen] = useState(false);
  const [viewedPeer, setViewedPeer] = useState<ConnectedNotePeer | null>(null);
  const [draft, setDraft] = useState("");
  const [color, setColor] = useState<NoteColorId>(DEFAULT_NOTE_COLOR);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");

  useEffect(() => {
    if (!composerOpen && !viewedPeer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        setComposerOpen(false);
        setViewedPeer(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [composerOpen, viewedPeer, busy]);

  function openComposer() {
    setDraft(ownNote?.text ?? "");
    setColor(ownNote?.color ?? DEFAULT_NOTE_COLOR);
    setFormError("");
    setComposerOpen(true);
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    const validation = noteValidationError(draft);
    if (validation) {
      setFormError(validation);
      return;
    }
    setBusy(true);
    setFormError("");
    try {
      await onSaveNote(normalizeNoteText(draft), color);
      setComposerOpen(false);
    } catch (caught) {
      setFormError(caught instanceof Error && caught.message ? caught.message : "Could not save your note.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (busy) return;
    setBusy(true);
    setFormError("");
    try {
      await onDeleteNote();
      setComposerOpen(false);
    } catch (caught) {
      setFormError(caught instanceof Error && caught.message ? caught.message : "Could not delete your note.");
    } finally {
      setBusy(false);
    }
  }

  const peerNotes = peers
    .filter((peer) => Boolean(notesByUser[peer.uid]))
    .sort((left, right) => {
      const rightTime = notesByUser[right.uid]?.updatedAt?.toMillis?.() ?? 0;
      const leftTime = notesByUser[left.uid]?.updatedAt?.toMillis?.() ?? 0;
      return rightTime - leftTime || left.name.localeCompare(right.name);
    });

  const viewedNote = viewedPeer ? notesByUser[viewedPeer.uid] ?? null : null;
  const previewText = normalizeNoteText(draft) || "Share a quick thought…";

  return (
    <section className="cadux-notes" aria-label="Cadux Notes">
      <div className="cadux-notes-head">
        <h2>Cadux Notes</h2>
        <button
          className="cadux-notes-action"
          type="button"
          onClick={openComposer}
          aria-label={ownNote ? "Edit your note" : "Add a note"}
        >
          {ownNote ? "Edit note" : "Add note"}
        </button>
      </div>

      {notesError && <p className="inline-error cadux-notes-error" role="alert">{notesError}</p>}

      <div className="cadux-notes-strip" role="list" aria-label="Connected notes">
        <div className="note-tile-item" role="listitem">
          <button
            type="button"
            className={`note-tile note-tile--own${ownNote ? " has-note" : ""}`}
            onClick={openComposer}
            aria-label={ownNote ? `Your note: ${ownNote.text}. Click to edit or delete.` : "Add your Cadux note"}
          >
            <span className="note-bubble-wrap">
              <span
                className={`note-cloud${ownNote ? "" : " is-placeholder"}`}
                style={ownNote ? bubbleVars(ownNote.color) : undefined}
              >
                <span className="note-cloud-text">{ownNote ? ownNote.text : "Note…"}</span>
              </span>
              <span className="note-cloud-dots" style={ownNote ? bubbleVars(ownNote.color) : undefined} aria-hidden="true">
                <span className="note-cloud-dot note-cloud-dot--lg" />
                <span className="note-cloud-dot note-cloud-dot--sm" />
              </span>
            </span>
            <span className="note-avatar-wrap">
              <AvatarBadge className="note-avatar" profile={currentUserProfile} emoji={currentUserAvatar} />
              {!ownNote && (
                <span className="note-add-badge" aria-hidden="true">
                  <Icon name="plus" />
                </span>
              )}
            </span>
            <span className="note-author-name">{ownNote ? "Your note" : "Share note"}</span>
          </button>
        </div>

        {peerNotes.map((peer) => {
          const note = notesByUser[peer.uid];
          if (!note) return null;
          return (
            <div key={peer.uid} className="note-tile-item" role="listitem">
              <button
                type="button"
                className="note-tile has-note"
                onClick={() => setViewedPeer(peer)}
                aria-label={`${peer.name}'s note: ${note.text}`}
              >
                <span className="note-bubble-wrap">
                  <span className="note-cloud" style={bubbleVars(note.color)}>
                    <span className="note-cloud-text">{note.text}</span>
                  </span>
                  <span className="note-cloud-dots" style={bubbleVars(note.color)} aria-hidden="true">
                    <span className="note-cloud-dot note-cloud-dot--lg" />
                    <span className="note-cloud-dot note-cloud-dot--sm" />
                  </span>
                </span>
                <span className="note-avatar-wrap">
                  <AvatarBadge className="note-avatar" profile={peer.profile} emoji={peer.avatar} />
                </span>
                <span className="note-author-name">{peer.name}</span>
              </button>
            </div>
          );
        })}
      </div>

      {composerOpen && (
        <div
          className="note-modal-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget && !busy) setComposerOpen(false);
          }}
        >
          <div className="note-modal" role="dialog" aria-modal="true" aria-labelledby="note-composer-title">
            <div className="note-modal-head">
              <div>
                <p className="eyebrow">Cadux Notes</p>
                <h2 id="note-composer-title">{ownNote ? "Edit your note" : "Share a note"}</h2>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setComposerOpen(false)}
                disabled={busy}
                aria-label="Close note editor"
              >
                <Icon name="close" />
              </button>
            </div>

            <div className="note-preview-stage" aria-label="Note preview">
              <div className="note-preview-tile">
                <span className="note-bubble-wrap">
                  <span
                    className={`note-cloud note-cloud--preview${normalizeNoteText(draft) ? "" : " is-draft-empty"}`}
                    style={bubbleVars(color)}
                  >
                    <span className="note-cloud-text">{previewText}</span>
                  </span>
                  <span className="note-cloud-dots" style={bubbleVars(color)} aria-hidden="true">
                    <span className="note-cloud-dot note-cloud-dot--lg" />
                    <span className="note-cloud-dot note-cloud-dot--sm" />
                  </span>
                </span>
                <AvatarBadge className="note-avatar note-avatar--preview" profile={currentUserProfile} emoji={currentUserAvatar} />
                <span className="note-author-name">Your note</span>
              </div>
            </div>

            <form className="note-form" onSubmit={(event) => void handleSave(event)}>
              <div className="note-field-head">
                <label className="field-label" htmlFor="cadux-note-input">Message</label>
                <span className="note-char-count" aria-live="polite">
                  {normalizeNoteText(draft).length}/{NOTE_MAX_LENGTH}
                </span>
              </div>
              <textarea
                id="cadux-note-input"
                className="text-input note-textarea"
                rows={3}
                maxLength={NOTE_MAX_LENGTH}
                placeholder="Share a status, mood, or quick check-in…"
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (formError) setFormError("");
                }}
                autoFocus
              />

              <div className="note-suggestions" aria-label="Quick note ideas">
                {NOTE_SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="note-suggestion-chip"
                    onClick={() => {
                      setDraft(suggestion);
                      setFormError("");
                    }}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>

              <div className="note-color-section">
                <span className="field-label">Bubble color</span>
                <div className="note-color-grid" role="radiogroup" aria-label="Bubble color">
                  {NOTE_COLORS.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={color === option.id}
                      aria-label={option.label}
                      title={option.label}
                      className={`note-color-swatch${color === option.id ? " is-selected" : ""}`}
                      style={{ backgroundColor: option.swatch }}
                      onClick={() => setColor(option.id)}
                    >
                      {color === option.id && <Icon name="check" />}
                    </button>
                  ))}
                </div>
              </div>

              <p className="small-note">Visible to people connected with you in Cadux conversations.</p>
              {formError && <p className="form-error" role="alert">{formError}</p>}

              <div className="note-modal-actions">
                {ownNote && (
                  <button
                    type="button"
                    className="btn btn--danger"
                    onClick={() => void handleDelete()}
                    disabled={busy}
                  >
                    {busy ? "Removing…" : "Delete note"}
                  </button>
                )}
                <div className="note-modal-actions-end">
                  <button type="button" className="btn btn--ghost" onClick={() => setComposerOpen(false)} disabled={busy}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn--primary" disabled={busy}>
                    {busy ? "Saving…" : ownNote ? "Save note" : "Share note"}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {viewedPeer && viewedNote && (
        <div
          className="note-modal-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setViewedPeer(null);
          }}
        >
          <div className="note-modal note-modal--viewer" role="dialog" aria-modal="true" aria-labelledby="note-viewer-title">
            <div className="note-modal-head">
              <div className="note-viewer-author">
                <AvatarBadge className="note-avatar note-avatar--viewer" profile={viewedPeer.profile} emoji={viewedPeer.avatar} />
                <div>
                  <h2 id="note-viewer-title">{viewedPeer.name}</h2>
                  <p className="small-note">
                    {viewedPeer.username ? `@${viewedPeer.username} · ` : ""}
                    Updated {formatNoteTimestamp(viewedNote)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setViewedPeer(null)}
                aria-label="Close note"
              >
                <Icon name="close" />
              </button>
            </div>

            <div className="note-viewer-stage">
              <span className="note-cloud note-cloud--full" style={bubbleVars(viewedNote.color)}>
                <span className="note-cloud-text">{viewedNote.text}</span>
              </span>
            </div>

            <div className="note-modal-actions">
              <div className="note-modal-actions-end">
                <button type="button" className="btn btn--ghost" onClick={() => setViewedPeer(null)}>
                  Close
                </button>
                {viewedPeer.conversationId && (
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => {
                      const targetId = viewedPeer.conversationId;
                      setViewedPeer(null);
                      if (targetId) onOpenConversation(targetId);
                    }}
                  >
                    Open chat
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
