import { useEffect, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import {
  formatBytes,
  formatDurationMs,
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
import { Icon } from "./Icon";

export function MediaDeliveryStatusLabel({
  media,
  own,
}: {
  media: MediaMessage;
  own: boolean;
}) {
  if (!own) return null;
  if (media.status === "uploading") {
    return <span className="media-status-chip">Uploading…</span>;
  }
  if (media.status === "purging" || (media.status === "available" && media.pendingDeviceCount <= 0) || media.status === "purged") {
    return (
      <span className="media-status-chip is-delivered" title="Delivered to all intended devices">
        <Icon name="check-check" />
        Delivered
      </span>
    );
  }
  if (media.status === "available") {
    return (
      <span className="media-status-chip" title="Uploaded to temporary storage, awaiting device download">
        <Icon name="check" />
        {media.pendingDeviceCount === 1 ? "Waiting for 1 device" : `Waiting for ${media.pendingDeviceCount} devices`}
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
  const timeLabel = job.status === "failed"
    ? "Failed"
    : job.status === "cancelled"
      ? "Cancelled"
      : `${job.progress}%`;

  return (
    <article className={`message-row is-own is-outbox${job.status === "failed" ? " is-failed" : ""}${grouped ? " is-grouped" : ""}`}>
      <div className="message-row-body">
        {!grouped && (
          <div className="message-meta">
            <strong>You</strong>
            <time>{timeLabel}</time>
          </div>
        )}
        <div className="message-bubble-wrap">
          <div className={`message-bubble media-bubble${job.status === "failed" ? " is-failed" : " is-sending"}`}>
            {job.previewObjectUrl && job.mediaCategory === "image" && (
              <div className="media-preview-frame">
                <img src={job.previewObjectUrl} alt={job.fileName} className="media-preview-img" />
              </div>
            )}
            <div className="media-doc-card">
              <span className="media-doc-icon" aria-hidden="true">
                <Icon name={job.mediaCategory === "video" ? "video" : job.mediaCategory === "audio" ? "mic" : job.mediaCategory === "image" ? "image" : "file"} />
              </span>
              <div className="media-doc-copy">
                <strong title={job.fileName}>{job.fileName}</strong>
                <span>{formatBytes(job.sizeBytes)} · {job.status === "hashing" ? "Preparing…" : job.status === "completing" ? "Finalizing…" : job.status === "uploading" ? `Uploading ${job.progress}%` : job.status === "queued" ? "Queued…" : job.status === "cancelled" ? "Cancelled" : "Upload failed"}</span>
              </div>
            </div>
            {job.caption && <p className="media-caption">{job.caption}</p>}
            {isBusy && (
              <div className="media-transfer-controls">
                <div className="media-progress-track" role="progressbar" aria-valuenow={job.progress} aria-valuemin={0} aria-valuemax={100}>
                  <div className="media-progress-fill" style={{ width: `${Math.max(4, job.progress)}%` }} />
                </div>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => onCancel(job.localId)}>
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
  senderName: string;
  senderAvatar: string;
  senderProfile?: UserProfile | null;
  grouped: boolean;
  localEntry: LocalMediaEntry | null;
  downloadJob: MediaDownloadJob | null;
  clockLabel: string;
  isoTimestamp?: string;
  onDownload: (media: MediaMessage) => void;
  onOpenLightbox: (entry: LocalMediaEntry, media: MediaMessage) => void;
  onSaveOrOpen: (entry: LocalMediaEntry, mode: "open" | "save") => void;
  onDeleteForEveryone: (media: MediaMessage) => void;
}) {
  const fileName = localEntry?.fileName || media.mediaMetadata?.fileName || "Attachment";
  const mimeType = localEntry?.mimeType || media.mediaMetadata?.mimeType || media.mimeType || "application/octet-stream";
  const caption = media.mediaMetadata?.caption || localEntry?.caption || "";
  const durationLabel = formatDurationMs(media.mediaMetadata?.durationMs);
  const sizeLabel = formatBytes(localEntry?.sizeBytes || media.plaintextSizeBytes);
  const isDeletedOrAborted = media.status === "deleted_by_sender" || media.status === "aborted";
  const isExpiredWithoutLocal = (media.status === "expired" || media.status === "purged") && !localEntry;
  const isDownloading = Boolean(downloadJob && (downloadJob.status === "queued" || downloadJob.status === "downloading" || downloadJob.status === "verifying" || downloadJob.status === "saving"));

  return (
    <article id={`media-${media.mediaId}`} className={`message-row${own ? " is-own" : ""}${grouped ? " is-grouped" : ""}`}>
      {!own && (
        <span className={`message-sender-avatar avatar-badge${grouped ? " is-spacer" : ""}`} aria-hidden={grouped || undefined}>
          {!grouped ? (senderProfile?.avatarSource === "google" && senderProfile.googlePhotoUrl
            ? <img src={senderProfile.googlePhotoUrl} alt="" />
            : senderAvatar) : null}
        </span>
      )}
      <div className="message-row-body">
        {!grouped && (
          <div className="message-meta">
            <strong>{own ? "You" : senderName}</strong>
            <time dateTime={isoTimestamp}>{clockLabel || "Just now"}</time>
            <MediaDeliveryStatusLabel media={media} own={own} />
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
            ) : localEntry ? (
              <>
                {media.mediaCategory === "image" && localEntry.previewUrl && (
                  <button
                    type="button"
                    className="media-preview-btn"
                    onClick={() => onOpenLightbox(localEntry, media)}
                    aria-label={`View image ${fileName}`}
                  >
                    <img src={localEntry.previewUrl} alt={fileName} className="media-preview-img" loading="lazy" />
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
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm media-expand-btn"
                      onClick={() => onOpenLightbox(localEntry, media)}
                    >
                      <Icon name="maximize" />Full screen
                    </button>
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
                        <button type="button" className="btn btn--ghost btn--sm" onClick={() => onSaveOrOpen(localEntry, "open")}>
                          Open
                        </button>
                      )}
                      <button type="button" className="btn btn--primary btn--sm" onClick={() => onSaveOrOpen(localEntry, "save")}>
                        <Icon name="download" />Save
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="media-doc-card">
                <span className="media-doc-icon" aria-hidden="true">
                  <Icon name={media.mediaCategory === "image" ? "image" : media.mediaCategory === "video" ? "video" : media.mediaCategory === "audio" ? "mic" : "file"} />
                </span>
                <div className="media-doc-copy">
                  <strong title={fileName}>{fileName}</strong>
                  <span>
                    {sizeLabel}
                    {durationLabel ? ` · ${durationLabel}` : ""}
                    {isDownloading
                      ? ` · ${downloadJob?.status === "verifying" ? "Verifying…" : downloadJob?.status === "saving" ? "Saving…" : `Downloading ${downloadJob?.progress ?? 0}%`}`
                      : downloadJob?.status === "failed"
                        ? ` · ${downloadJob.errorMessage || "Download failed"}`
                        : media.status === "uploading"
                          ? " · Sender uploading…"
                          : " · Ready to download"}
                  </span>
                </div>
                {media.status === "available" && !isDownloading && (
                  <button type="button" className="btn btn--primary btn--sm" onClick={() => onDownload(media)}>
                    <Icon name="download" />{downloadJob?.status === "failed" ? "Retry" : "Download"}
                  </button>
                )}
              </div>
            )}

            {isDownloading && (
              <div className="media-transfer-controls">
                <div className="media-progress-track" role="progressbar" aria-valuenow={downloadJob?.progress ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <div className="media-progress-fill" style={{ width: `${Math.max(4, downloadJob?.progress ?? 0)}%` }} />
                </div>
              </div>
            )}

            {caption && !isDeletedOrAborted && <p className="media-caption">{caption}</p>}

            {!isDeletedOrAborted && !isExpiredWithoutLocal && (
              <div className="media-bubble-footer">
                {grouped && <MediaDeliveryStatusLabel media={media} own={own} />}
                {localEntry && media.mediaCategory !== "document" && (
                  <button
                    type="button"
                    className="media-inline-action"
                    onClick={(event: MouseEvent<HTMLButtonElement>) => {
                      event.stopPropagation();
                      onSaveOrOpen(localEntry, "save");
                    }}
                  >
                    Save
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
