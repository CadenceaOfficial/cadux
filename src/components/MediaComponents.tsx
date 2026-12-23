import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import {
  formatBytes,
  formatDurationMs,
  type MediaCategory,
  type MediaDownloadJob,
  type MediaMessage,
  type MediaUploadJob,
} from "../domain/media";
import type { UserProfile } from "../domain/models";
import {
  listAllLocalMediaForUser,
  saveOrOpenDownloadedMedia,
  type LocalMediaEntry,
} from "../media/mediaLocalStore";
import { isAndroidNative } from "../native/android";
import { ROUTES } from "../routes";
import { AvatarBadge } from "./AvatarBadge";
import { Icon } from "./Icon";

function computeVisualBoxStyle(
  width?: number | null,
  height?: number | null,
  category: MediaCategory = "image",
): CSSProperties {
  const maxW = 292;
  const maxH = 340;
  if (width && height && width > 0 && height > 0) {
    const scale = Math.min(maxW / width, maxH / height, 1);
    const displayW = Math.max(132, Math.round(width * scale));
    return {
      width: `min(${displayW}px, 70vw)`,
      aspectRatio: `${width} / ${height}`,
      maxHeight: `${maxH}px`,
    };
  }
  return category === "video"
    ? { width: "min(276px, 70vw)", aspectRatio: "16 / 10" }
    : { width: "min(256px, 68vw)", aspectRatio: "4 / 3" };
}

export function MediaDeliveryStatusLabel({
  media,
  own,
  seen = false,
}: {
  media: MediaMessage;
  own: boolean;
  seen?: boolean;
}) {
  if (!own) return null;
  if (media.status === "uploading") {
    return (
      <span className="msg-tick msg-clock is-pending" aria-label="Pending upload" title="Pending upload">
        <Icon name="clock" />
      </span>
    );
  }
  if (media.status === "available" || media.status === "purging" || media.status === "purged") {
    const title = seen
      ? "Seen"
      : media.pendingDeviceCount <= 0
        ? "Sent · Delivered"
        : "Sent";
    return (
      <span
        className={`msg-tick msg-lines ${seen ? "is-seen" : "is-sent-orange"}`}
        aria-label={seen ? "Seen" : "Sent"}
        title={title}
      >
        <span className="msg-line-bar" />
        {seen && <span className="msg-line-bar" />}
      </span>
    );
  }
  return null;
}

export function MediaUploadRow({
  job,
  grouped,
  onCancel,
  onRetry,
  onDismiss,
}: {
  job: MediaUploadJob;
  grouped: boolean;
  onCancel: (localId: string) => void;
  onRetry: (localId: string) => void;
  onDismiss: (localId: string) => void;
}) {
  const isBusy = job.status === "queued" || job.status === "hashing" || job.status === "uploading" || job.status === "completing";
  const hasImagePreview = Boolean(job.previewObjectUrl && job.mediaCategory === "image");
  const hasVideoPreview = Boolean(job.previewObjectUrl && job.mediaCategory === "video");
  const isCompact = !hasImagePreview && !hasVideoPreview;
  const timeLabel = job.status === "failed"
    ? "Failed"
    : job.status === "cancelled"
      ? "Cancelled"
      : "Sending…";

  return (
    <article className={`message-row is-own is-outbox${job.status === "failed" ? " is-failed" : ""}${grouped ? " is-grouped" : ""}`}>
      <div className="message-row-body">
        {!grouped && (
          <div className="message-meta">
            <strong>You</strong>
            <time>{timeLabel}</time>
            {isBusy && (
              <span className="msg-tick msg-clock is-pending" aria-label="Pending upload" title="Pending upload">
                <Icon name="clock" />
              </span>
            )}
          </div>
        )}
        <div className="message-bubble-wrap">
          <div className={`message-bubble media-bubble${job.status === "failed" ? " is-failed" : " is-sending"}`}>
            <div className={`media-attachment-frame${isCompact ? " is-compact" : " is-media-visual"}`}>
              {hasImagePreview ? (
                <img
                  src={job.previewObjectUrl}
                  alt={job.fileName}
                  className="media-preview-img"
                  style={job.width && job.height ? { aspectRatio: `${job.width} / ${job.height}` } : undefined}
                />
              ) : hasVideoPreview ? (
                <video
                  src={job.previewObjectUrl}
                  className="media-preview-video"
                  controls
                  playsInline
                  preload="metadata"
                />
              ) : (
                <div className="media-doc-card">
                  <span className="media-doc-icon" aria-hidden="true">
                    <Icon name={job.mediaCategory === "video" ? "video" : job.mediaCategory === "audio" ? "mic" : job.mediaCategory === "image" ? "image" : "file"} />
                  </span>
                  <div className="media-doc-copy">
                    <strong title={job.fileName}>{job.fileName}</strong>
                    <span>{formatBytes(job.sizeBytes)}</span>
                  </div>
                </div>
              )}
            </div>
            {job.caption && <p className="media-caption">{job.caption}</p>}
            {isBusy && (
              <div className="media-bubble-footer">
                {grouped && (
                  <span className="msg-tick msg-clock is-pending" aria-label="Pending upload" title="Pending upload">
                    <Icon name="clock" />
                  </span>
                )}
                <button type="button" className="media-inline-action" onClick={() => onCancel(job.localId)}>
                  Cancel
                </button>
              </div>
            )}
            {(job.status === "failed" || job.status === "cancelled") && (
              <div className="message-outbox-failed" role="status">
                <span>{job.errorMessage || (job.status === "cancelled" ? "Upload cancelled." : "Upload did not finish.")}</span>
                <div className="message-outbox-actions">
                  <button type="button" className="btn btn--primary btn--sm" onClick={() => onRetry(job.localId)}>Retry</button>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => onDismiss(job.localId)}>Remove</button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

export function MediaMessageRow({
  media,
  own,
  seen = false,
  senderName,
  senderAvatar,
  senderProfile,
  grouped,
  localEntry,
  downloadJob,
  clockLabel,
  isoTimestamp,
  onDownload,
  onOpenLightbox,
  onSaveOrOpen,
  onDeleteForEveryone,
}: {
  media: MediaMessage;
  own: boolean;
  seen?: boolean;
  senderName: string;
  senderAvatar: string;
  senderProfile?: UserProfile | null;
  grouped: boolean;
  localEntry: LocalMediaEntry | null;
  downloadJob: MediaDownloadJob | null;
  clockLabel: string;
  isoTimestamp?: string;
  onDownload: (media: MediaMessage) => Promise<void> | void;
  onOpenLightbox: (entry: LocalMediaEntry, media: MediaMessage) => void;
  onSaveOrOpen: (entry: LocalMediaEntry, mode: "open" | "save") => Promise<void> | void;
  onDeleteForEveryone: (media: MediaMessage) => void;
}) {
  const fileName = localEntry?.fileName || media.mediaMetadata?.fileName || "Attachment";
  const mimeType = localEntry?.mimeType || media.mediaMetadata?.mimeType || media.mimeType || "application/octet-stream";
  const caption = media.mediaMetadata?.caption || localEntry?.caption || "";
  const durationLabel = formatDurationMs(media.mediaMetadata?.durationMs);
  const sizeLabel = formatBytes(localEntry?.sizeBytes || media.plaintextSizeBytes);
  const isDeletedOrAborted = media.status === "deleted_by_sender" || media.status === "aborted";
  const isExpiredWithoutLocal = (media.status === "expired" || media.status === "purged") && !localEntry;
  const isDownloading = Boolean(
    downloadJob && (downloadJob.status === "queued" || downloadJob.status === "downloading" || downloadJob.status === "verifying" || downloadJob.status === "saving"),
  );
  const showGlassBreathing = !own && !localEntry && isDownloading;
  const isCompactKind = media.mediaCategory === "document" || media.mediaCategory === "audio";
  const isIncomingDownloadable = !own && !isDeletedOrAborted && !isExpiredWithoutLocal && (Boolean(localEntry) || (media.status === "available" && !isDownloading));

  const [justDownloaded, setJustDownloaded] = useState(false);
  const settleTimerRef = useRef<number | null>(null);
  const hadLocalRef = useRef(Boolean(localEntry));
  const wasDownloadingRef = useRef(showGlassBreathing);

  function triggerSettleFeedback() {
    setJustDownloaded(true);
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => {
      setJustDownloaded(false);
      settleTimerRef.current = null;
    }, 480);
  }

  useEffect(() => {
    if (!own && !hadLocalRef.current && Boolean(localEntry) && wasDownloadingRef.current) {
      triggerSettleFeedback();
    }
    hadLocalRef.current = Boolean(localEntry);
    wasDownloadingRef.current = showGlassBreathing;
  }, [localEntry, own, showGlassBreathing]);

  useEffect(() => () => {
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
  }, []);

  async function handleSaveClick(entry: LocalMediaEntry, event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    try {
      await Promise.resolve(onSaveOrOpen(entry, "save"));
      triggerSettleFeedback();
    } catch {
      // Failure toast/error is surfaced by caller; never play success settle animation on failure.
    }
  }

  const pendingBoxStyle = !localEntry && !isCompactKind
    ? computeVisualBoxStyle(media.mediaMetadata?.width, media.mediaMetadata?.height, media.mediaCategory)
    : undefined;

  return (
    <article id={`media-${media.mediaId}`} className={`message-row${own ? " is-own" : ""}${grouped ? " is-grouped" : ""}`}>
      {!own && (
        <AvatarBadge
          className={`message-sender-avatar${grouped ? " is-spacer" : ""}`}
          profile={grouped ? null : senderProfile}
          emoji={grouped ? "" : senderAvatar}
        />
      )}
      <div className="message-row-body">
        {!grouped && (
          <div className="message-meta">
            <strong>{own ? "You" : senderName}</strong>
            <time dateTime={isoTimestamp}>{clockLabel || "Just now"}</time>
            <MediaDeliveryStatusLabel media={media} own={own} seen={seen} />
          </div>
        )}
        <div className="message-bubble-wrap">
          <div className="message-bubble media-bubble">
            {isDeletedOrAborted ? (
              <div className="media-tombstone">
                <Icon name="info" />
                <span>{media.status === "deleted_by_sender" ? "Media deleted by sender." : "Upload cancelled."}</span>
              </div>
            ) : isExpiredWithoutLocal ? (
              <div className="media-tombstone">
                <Icon name="clock" />
                <span>{media.status === "purged" ? "Media already delivered and cleared from temporary storage." : "Temporary media expired before download."}</span>
              </div>
            ) : (
              <div
                className={`media-attachment-frame${isCompactKind ? " is-compact" : " is-media-visual"}${isIncomingDownloadable ? " has-download-action" : ""}${justDownloaded ? " is-download-settled" : ""}`}
                style={pendingBoxStyle}
              >
                {localEntry ? (
                  <>
                    {media.mediaCategory === "image" && localEntry.previewUrl && (
                      <button
                        type="button"
                        className="media-preview-btn"
                        onClick={() => onOpenLightbox(localEntry, media)}
                        aria-label={`View image ${fileName}`}
                      >
                        <img
                          src={localEntry.previewUrl}
                          alt={fileName}
                          className="media-preview-img"
                          loading="lazy"
                        />
                      </button>
                    )}

                    {media.mediaCategory === "video" && localEntry.previewUrl && (
                      <div className="media-video-wrap">
                        <video
                          src={localEntry.previewUrl}
                          className="media-preview-video"
                          controls
                          playsInline
                          preload="metadata"
                        />
                      </div>
                    )}

                    {media.mediaCategory === "audio" && localEntry.previewUrl && (
                      <div className="media-audio-card">
                        <div className="media-audio-head">
                          <Icon name="mic" />
                          <strong>{fileName}</strong>
                          <span>{durationLabel ? `${durationLabel} · ` : ""}{sizeLabel}</span>
                        </div>
                        <audio src={localEntry.previewUrl} className="media-preview-audio" controls preload="metadata" />
                      </div>
                    )}

                    {media.mediaCategory === "document" && (
                      <div className="media-doc-card">
                        <span className="media-doc-icon" aria-hidden="true"><Icon name="file" /></span>
                        <div className="media-doc-copy">
                          <strong title={fileName}>{fileName}</strong>
                          <span>{sizeLabel} · {mimeType}</span>
                        </div>
                        <div className="media-doc-actions">
                          {(mimeType === "application/pdf" || mimeType.startsWith("text/")) && !isAndroidNative() && (
                            <button type="button" className="btn btn--ghost btn--sm" onClick={() => onOpenLightbox(localEntry, media)}>
                              Preview
                            </button>
                          )}
                          {isAndroidNative() && (
                            <button type="button" className="btn btn--ghost btn--sm" onClick={() => void onSaveOrOpen(localEntry, "open")}>
                              Open
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </>
                ) : isCompactKind ? (
                  <div className="media-doc-card">
                    <span className="media-doc-icon" aria-hidden="true">
                      <Icon name={media.mediaCategory === "audio" ? "mic" : "file"} />
                    </span>
                    <div className="media-doc-copy">
                      <strong title={fileName}>{fileName}</strong>
                      <span>
                        {sizeLabel}
                        {durationLabel ? ` · ${durationLabel}` : ""}
                        {downloadJob?.status === "failed"
                          ? ` · ${downloadJob.errorMessage || "Download failed"}`
                          : media.status === "uploading"
                            ? " · Pending"
                            : !isDownloading
                              ? " · Ready"
                              : ""}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="media-pending-surface">
                    {!showGlassBreathing && (
                      <>
                        <span className="media-pending-glyph" aria-hidden="true">
                          <Icon name={media.mediaCategory === "video" ? "video" : "image"} />
                        </span>
                        <span className="media-pending-meta">
                          {fileName} · {sizeLabel}
                          {downloadJob?.status === "failed" ? ` · ${downloadJob.errorMessage || "Tap to retry"}` : ""}
                        </span>
                      </>
                    )}
                  </div>
                )}

                {showGlassBreathing && (
                  <div className="media-glass-breathe" role="status" aria-label={`Receiving ${fileName}`}>
                    <span className="media-glass-wave media-glass-wave--outer" aria-hidden="true" />
                    <span className="media-glass-wave media-glass-wave--inner" aria-hidden="true" />
                    <span className="media-glass-core" aria-hidden="true" />
                  </div>
                )}

                {isIncomingDownloadable && (
                  <button
                    type="button"
                    className="media-download-icon-btn"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (localEntry) {
                        void handleSaveClick(localEntry, event);
                      } else {
                        void onDownload(media);
                      }
                    }}
                    aria-label={
                      localEntry
                        ? `Download ${fileName}`
                        : downloadJob?.status === "failed"
                          ? `Retry download ${fileName}`
                          : `Download ${fileName}`
                    }
                    title={localEntry ? `Save ${fileName}` : downloadJob?.status === "failed" ? "Retry download" : `Download ${fileName}`}
                  >
                    <Icon name="download" />
                  </button>
                )}
              </div>
            )}

            {caption && !isDeletedOrAborted && <p className="media-caption">{caption}</p>}

            {!isDeletedOrAborted && !isExpiredWithoutLocal && (
              <div className="media-bubble-footer">
                {grouped && <MediaDeliveryStatusLabel media={media} own={own} seen={seen} />}
                {localEntry && media.mediaCategory === "video" && (
                  <button
                    type="button"
                    className="media-inline-action"
                    onClick={(event: MouseEvent<HTMLButtonElement>) => {
                      event.stopPropagation();
                      onOpenLightbox(localEntry, media);
                    }}
                  >
                    Full screen
                  </button>
                )}
                {own && (media.status === "available" || media.status === "uploading") && (
                  <button
                    type="button"
                    className="media-inline-action is-danger"
                    onClick={(event: MouseEvent<HTMLButtonElement>) => {
                      event.stopPropagation();
                      onDeleteForEveryone(media);
                    }}
                  >
                    Delete for everyone
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

export function MediaLightbox({
  entry,
  onClose,
  onSave,
  onOpenExternal,
}: {
  entry: LocalMediaEntry;
  onClose: () => void;
  onSave: () => void;
  onOpenExternal: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = oldOverflow;
    };
  }, [onClose]);

  return createPortal(
    <div
      className="media-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={entry.fileName}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="media-lightbox-bar">
        <div className="media-lightbox-title">
          <strong>{entry.fileName}</strong>
          <span>{formatBytes(entry.sizeBytes)}</span>
        </div>
        <div className="media-lightbox-actions">
          {isAndroidNative() && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenExternal}>
              Open in app
            </button>
          )}
          <button type="button" className="btn btn--primary btn--sm" onClick={onSave}>
            <Icon name="download" />Save
          </button>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close media preview">
            <Icon name="close" />
          </button>
        </div>
      </div>
      <div className="media-lightbox-stage">
        {entry.mediaCategory === "image" && <img src={entry.previewUrl} alt={entry.fileName} />}
        {entry.mediaCategory === "video" && <video src={entry.previewUrl} controls autoPlay playsInline />}
        {entry.mediaCategory === "document" && (
          <iframe
            src={entry.previewUrl}
            title={entry.fileName}
            className="media-lightbox-doc"
            sandbox="allow-scripts allow-same-origin"
          />
        )}
      </div>
    </div>,
    document.body,
  );
}

export function SharedFilesSidebarPanel({
  userId,
  onBackToMessages,
}: {
  userId: string;
  onBackToMessages: () => void;
}) {
  const [filter, setFilter] = useState<"all" | "image" | "video" | "document">("all");
  const [entries, setEntries] = useState<LocalMediaEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void listAllLocalMediaForUser(userId)
      .then((items) => {
        if (active) setEntries(items);
      })
      .catch(() => {
        if (active) setEntries([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [userId]);

  const filtered = entries.filter((item) => filter === "all" || item.mediaCategory === filter);

  return (
    <div className="rail-section-panel rail-section-panel--list">
      <div className="media-filter-row" role="tablist" aria-label="Filter saved media">
        {(["all", "image", "video", "document"] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={filter === tab}
            className={`btn btn--sm ${filter === tab ? "btn--primary" : "btn--ghost"}`}
            onClick={() => setFilter(tab)}
          >
            {tab === "all" ? "All" : tab === "image" ? "Images" : tab === "video" ? "Videos" : "Docs"}
          </button>
        ))}
      </div>
      <div className="conversation-list" role="list" aria-label="Saved local media">
        {loading && <p className="conversation-empty">Loading saved device media…</p>}
        {!loading && filtered.map((item) => (
          <Link
            key={item.key}
            className="conversation-item"
            to={`${ROUTES.chat}/${item.conversationId}`}
            onClick={onBackToMessages}
            role="listitem"
          >
            <span className="conversation-avatar media-rail-thumb">
              {item.mediaCategory === "image" && item.previewUrl ? (
                <img src={item.previewUrl} alt="" />
              ) : (
                <Icon name={item.mediaCategory === "video" ? "video" : item.mediaCategory === "audio" ? "mic" : "file"} />
              )}
            </span>
            <span className="conversation-item-copy">
              <span className="conversation-item-row"><strong>{item.fileName}</strong></span>
              <span className="conversation-item-row">
                <span className="conversation-item-preview">{formatBytes(item.sizeBytes)} · Saved on this device</span>
              </span>
            </span>
          </Link>
        ))}
        {!loading && !filtered.length && (
          <p className="conversation-empty">No media cached on this device yet. Images, videos, audio and documents sent or received appear here automatically.</p>
        )}
      </div>
      <div className="rail-section-footer-actions">
        <button className="btn btn--primary btn--sm" type="button" onClick={onBackToMessages}>Messages</button>
      </div>
    </div>
  );
}

export function DetailsSharedMediaSection({
  mediaMessages,
  localMediaByKey,
  userId,
  mediaExpanded,
  onToggleExpanded,
  onOpenLightbox,
  onDownloadMedia,
}: {
  mediaMessages: MediaMessage[];
  localMediaByKey: Record<string, LocalMediaEntry>;
  userId: string;
  mediaExpanded: boolean;
  onToggleExpanded: () => void;
  onOpenLightbox: (entry: LocalMediaEntry, media: MediaMessage) => void;
  onDownloadMedia: (media: MediaMessage) => void;
}) {
  const activeMedia = mediaMessages.filter((item) => item.status !== "deleted_by_sender" && item.status !== "aborted");
  const previewTiles = activeMedia.slice(0, 3);

  return (
    <>
      <button type="button" className="details-row details-row-btn" onClick={onToggleExpanded} aria-expanded={mediaExpanded}>
        <span className="details-row-label"><Icon name="image" />Shared media</span>
        <span className="details-row-count">{activeMedia.length}</span>
      </button>
      <button
        type="button"
        className="details-media-grid details-media-grid-btn"
        onClick={onToggleExpanded}
        aria-expanded={mediaExpanded}
        aria-label="Shared media gallery"
      >
        {[0, 1, 2].map((slot) => {
          const item = previewTiles[slot];
          const local = item ? localMediaByKey[`${userId}:${item.conversationId}:${item.mediaId}`] : undefined;
          return (
            <span key={slot} className="details-media-tile" aria-hidden="true">
              {local && item?.mediaCategory === "image" && local.previewUrl ? (
                <img src={local.previewUrl} alt="" className="details-media-thumb" />
              ) : (
                <Icon name={item?.mediaCategory === "video" ? "video" : item?.mediaCategory === "audio" ? "mic" : slot === 1 ? "file" : "image"} />
              )}
            </span>
          );
        })}
      </button>
      {mediaExpanded && (
        <div className="details-shared-list">
          {!activeMedia.length ? (
            <p className="small-note details-row-note">No shared photos, videos, audio, or documents in this conversation yet.</p>
          ) : (
            activeMedia.slice(0, 12).map((item) => {
              const local = localMediaByKey[`${userId}:${item.conversationId}:${item.mediaId}`];
              const name = local?.fileName || item.mediaMetadata?.fileName || "Attachment";
              return (
                <div key={item.mediaId} className="details-shared-item">
                  <span className="details-shared-item-name" title={name}>{name}</span>
                  {local ? (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => {
                        const effectiveMime = item.mediaMetadata?.mimeType || item.mimeType || "";
                        if (item.mediaCategory === "image" || item.mediaCategory === "video" || effectiveMime === "application/pdf") {
                          onOpenLightbox(local, item);
                        } else {
                          void saveOrOpenDownloadedMedia({ ...local, openExternally: false });
                        }
                      }}
                    >
                      Open
                    </button>
                  ) : item.status === "available" ? (
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => onDownloadMedia(item)}>
                      Get
                    </button>
                  ) : (
                    <span className="small-note">{item.status}</span>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </>
  );
}
