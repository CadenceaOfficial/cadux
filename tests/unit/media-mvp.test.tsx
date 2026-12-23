import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatBytes,
  formatDurationMs,
  inferMediaCategoryFromMime,
  MEDIA_LIMITS,
  normalizeMediaMimeType,
  validateClientMediaFile,
  type MediaMessage,
  type MediaUploadJob,
} from "../../src/domain/media";
import { MediaMessageRow, MediaUploadRow } from "../../src/components/MediaComponents";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("Cadux Media MVP domain & client integration", () => {
  it("enforces MVP file limits, MIME normalization, and blocks dangerous executable/HTML/SVG uploads", () => {
    expect(MEDIA_LIMITS.maxFileBytes).toBe(50 * 1024 * 1024);
    expect(MEDIA_LIMITS.chunkBytes).toBe(5 * 1024 * 1024);
    expect(MEDIA_LIMITS.retentionDays).toBe(7);

    expect(inferMediaCategoryFromMime("image/png")).toBe("image");
    expect(inferMediaCategoryFromMime("video/mp4")).toBe("video");
    expect(inferMediaCategoryFromMime("audio/ogg")).toBe("audio");
    expect(inferMediaCategoryFromMime("application/pdf")).toBe("document");
    expect(normalizeMediaMimeType("", "report.pdf")).toBe("application/pdf");

    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatDurationMs(65_000)).toBe("1:05");

    const okPdf = validateClientMediaFile({ name: "notes.pdf", type: "application/pdf", size: 1200 });
    expect(okPdf).toEqual({ ok: true, category: "document", mimeType: "application/pdf", safeName: "notes.pdf" });

    const oversized = validateClientMediaFile({ name: "huge.mp4", type: "video/mp4", size: 51 * 1024 * 1024 });
    expect(oversized.ok).toBe(false);

    const svg = validateClientMediaFile({ name: "xss.svg", type: "image/svg+xml", size: 512 });
    expect(svg.ok).toBe(false);
  });

  it("permits cadux-staging only for non-production targets and resolves staging media worker URLs", async () => {
    vi.stubEnv("VITE_USE_FIREBASE_EMULATORS", "false");
    vi.stubEnv("VITE_BUILD_TARGET", "staging");
    vi.stubEnv("VITE_FIREBASE_API_KEY", "AIzaSyStagingTest");
    vi.stubEnv("VITE_FIREBASE_AUTH_DOMAIN", "cadux-staging.firebaseapp.com");
    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "cadux-staging");
    vi.stubEnv("VITE_FIREBASE_APP_ID", "1:123:web:staging");
    vi.stubEnv("VITE_FIREBASE_MESSAGING_SENDER_ID", "123");
    vi.stubEnv("VITE_MEDIA_WORKER_URL", "https://cadux-media-worker-staging.example.workers.dev/");
    vi.resetModules();

    const client = await import("../../src/firebase/client");
    const cfg = await import("../../src/media/mediaConfig");
    expect(client.firebaseReady).toBe(true);
    expect(client.activeFirebaseProjectId).toBe("cadux-staging");
    expect(cfg.resolveMediaWorkerBaseUrl()).toBe("https://cadux-media-worker-staging.example.workers.dev");

    vi.stubEnv("VITE_BUILD_TARGET", "production-release");
    vi.resetModules();
    const blockedProd = await import("../../src/firebase/client");
    expect(blockedProd.firebaseReady).toBe(false);

    const { deleteApp, getApps } = await import("firebase/app");
    await Promise.all(getApps().map((existingApp) => deleteApp(existingApp)));

    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "cadux-22a5d");
    vi.stubEnv("VITE_FIREBASE_AUTH_DOMAIN", "cadux-22a5d.firebaseapp.com");
    vi.stubEnv("VITE_MEDIA_WORKER_URL", "");
    vi.stubEnv("MODE", "production");
    vi.stubEnv("VITEST", "");
    vi.resetModules();
    const prodClient = await import("../../src/firebase/client");
    const prodMediaCfg = await import("../../src/media/mediaConfig");
    expect(prodClient.firebaseReady).toBe(true);
    expect(prodClient.activeFirebaseProjectId).toBe("cadux-22a5d");
    expect(prodMediaCfg.resolveMediaWorkerBaseUrl()).toBe("https://cadux-media-worker.cadenceaofficial-ai.workers.dev");
  });

  it("renders sender clock while uploading, single orange sent mark when unseen, double mark when seen, and recipient glass breathing without progress bars", () => {
    const onCancel = vi.fn();
    const onRetry = vi.fn();
    const onDismiss = vi.fn();

    const uploadingJob: MediaUploadJob = {
      localId: "up_1",
      uid: "u1",
      conversationId: "dm_1_2",
      fileName: "holiday.mp4",
      mimeType: "video/mp4",
      mediaCategory: "video",
      sizeBytes: 12_000_000,
      partCount: 3,
      completedParts: 1,
      progress: 42,
      status: "uploading",
      createdAtMs: Date.now(),
    };

    const { rerender } = render(
      <MediaUploadRow
        job={uploadingJob}
        grouped={false}
        onCancel={onCancel}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByText("holiday.mp4")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByLabelText("Pending upload")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledWith("up_1");

    rerender(
      <MediaUploadRow
        job={{ ...uploadingJob, status: "failed", errorMessage: "Network dropped" }}
        grouped={false}
        onCancel={onCancel}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith("up_1");

    const media: MediaMessage = {
      id: "med_1",
      mediaId: "med_1",
      conversationId: "dm_1_2",
      senderId: "u1",
      mediaCategory: "document",
      mimeType: "application/pdf",
      mediaMetadata: { fileName: "invoice.pdf", mimeType: "application/pdf" },
      plaintextSizeBytes: 4096,
      encryptedSizeBytes: 4096,
      chunkSizeBytes: MEDIA_LIMITS.chunkBytes,
      partCount: 1,
      ciphertextSha256: "a".repeat(64),
      plaintextSha256: "a".repeat(64),
      targetUids: ["u2"],
      pendingDeviceCount: 1,
      status: "available",
      createdAt: null,
      expiresAt: null,
      purgedAt: null,
    };

    const onDelete = vi.fn();
    const { rerender: rerenderMedia } = render(
      <MediaMessageRow
        media={media}
        own={true}
        seen={false}
        senderName="You"
        senderAvatar="🙂"
        grouped={false}
        localEntry={{
          key: "u1:dm_1_2:med_1",
          uid: "u1",
          conversationId: "dm_1_2",
          mediaId: "med_1",
          fileName: "invoice.pdf",
          mimeType: "application/pdf",
          mediaCategory: "document",
          sizeBytes: 4096,
          sha256: "a".repeat(64),
          savedAtMs: Date.now(),
          previewUrl: "blob:http://localhost/invoice",
        }}
        downloadJob={null}
        clockLabel="10:00"
        onDownload={vi.fn()}
        onOpenLightbox={vi.fn()}
        onSaveOrOpen={vi.fn()}
        onDeleteForEveryone={onDelete}
      />,
    );
    expect(screen.getByLabelText("Sent")).toHaveClass("is-sent-orange");
    expect(screen.getByText("invoice.pdf")).toBeInTheDocument();
    expect(document.querySelector(".media-glass-breathe")).toBeNull();

    rerenderMedia(
      <MediaMessageRow
        media={{ ...media, pendingDeviceCount: 0 }}
        own={true}
        seen={true}
        senderName="You"
        senderAvatar="🙂"
        grouped={false}
        localEntry={{
          key: "u1:dm_1_2:med_1",
          uid: "u1",
          conversationId: "dm_1_2",
          mediaId: "med_1",
          fileName: "invoice.pdf",
          mimeType: "application/pdf",
          mediaCategory: "document",
          sizeBytes: 4096,
          sha256: "a".repeat(64),
          savedAtMs: Date.now(),
          previewUrl: "blob:http://localhost/invoice",
        }}
        downloadJob={null}
        clockLabel="10:00"
        onDownload={vi.fn()}
        onOpenLightbox={vi.fn()}
        onSaveOrOpen={vi.fn()}
        onDeleteForEveryone={onDelete}
      />,
    );
    expect(screen.getByLabelText("Seen")).toHaveClass("is-seen");
    fireEvent.click(screen.getByRole("button", { name: "Delete for everyone" }));
    expect(onDelete).toHaveBeenCalledWith({ ...media, pendingDeviceCount: 0 });

    const onDownload = vi.fn();
    const incomingPhoto: MediaMessage = {
      ...media,
      mediaId: "med_img_1",
      id: "med_img_1",
      mediaCategory: "image",
      mimeType: "image/jpeg",
      mediaMetadata: { fileName: "portrait.jpg", mimeType: "image/jpeg", width: 900, height: 1600 },
    };

    const { rerender: rerenderRecipient } = render(
      <MediaMessageRow
        media={incomingPhoto}
        own={false}
        senderName="Alice"
        senderAvatar="🙂"
        grouped={false}
        localEntry={null}
        downloadJob={null}
        clockLabel="10:01"
        onDownload={onDownload}
        onOpenLightbox={vi.fn()}
        onSaveOrOpen={vi.fn()}
        onDeleteForEveryone={vi.fn()}
      />,
    );
    const frame = document.querySelector("#media-med_img_1 .media-attachment-frame") as HTMLElement;
    expect(frame.style.aspectRatio).toBe("900 / 1600");
    expect(document.querySelector("#media-med_img_1 .media-glass-breathe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Download portrait.jpg" }));
    expect(onDownload).toHaveBeenCalledWith(incomingPhoto);

    rerenderRecipient(
      <MediaMessageRow
        media={incomingPhoto}
        own={false}
        senderName="Alice"
        senderAvatar="🙂"
        grouped={false}
        localEntry={null}
        downloadJob={{
          key: "u2:dm_1_2:med_img_1",
          conversationId: "dm_1_2",
          mediaId: "med_img_1",
          progress: 50,
          status: "downloading",
        }}
        clockLabel="10:01"
        onDownload={onDownload}
        onOpenLightbox={vi.fn()}
        onSaveOrOpen={vi.fn()}
        onDeleteForEveryone={vi.fn()}
      />,
    );
    expect(document.querySelector("#media-med_img_1 .media-glass-breathe")).not.toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();

    rerenderRecipient(
      <MediaMessageRow
        media={incomingPhoto}
        own={false}
        senderName="Alice"
        senderAvatar="🙂"
        grouped={false}
        localEntry={{
          key: "u2:dm_1_2:med_img_1",
          uid: "u2",
          conversationId: "dm_1_2",
          mediaId: "med_img_1",
          fileName: "portrait.jpg",
          mimeType: "image/jpeg",
          mediaCategory: "image",
          sizeBytes: 4096,
          sha256: "a".repeat(64),
          savedAtMs: Date.now(),
          previewUrl: "blob:http://localhost/portrait",
        }}
        downloadJob={null}
        clockLabel="10:01"
        onDownload={onDownload}
        onOpenLightbox={vi.fn()}
        onSaveOrOpen={vi.fn()}
        onDeleteForEveryone={vi.fn()}
      />,
    );
    expect(document.querySelector("#media-med_img_1 .media-glass-breathe")).toBeNull();
    expect(screen.getByRole("button", { name: "Download portrait.jpg" })).toBeInTheDocument();
  });
});
