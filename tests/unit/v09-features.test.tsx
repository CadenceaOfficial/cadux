import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Timestamp } from "firebase/firestore";
import type { User } from "firebase/auth";
import {
  clearConnectionDiagnostics,
  getRecentConnectionDiagnostics,
  isTransientConnectionError,
  recordConnectionDiagnostic,
  refreshAuthTokenSafely,
  runWithConnectionRecovery,
} from "../../src/firebase/connection";
import {
  evaluateConversationNotification,
  formatNotificationPreview,
} from "../../src/notifications/messageNotifications";
import { isValidGooglePhotoUrl, resolveAvatarSource } from "../../src/domain/avatars";
import { extractGoogleProfileInfo } from "../../src/firebase/auth";
import { AvatarBadge } from "../../src/components/AvatarBadge";
import { EmojiPicker, loadEmojiDataset, resolveEmojiWithSkinTone } from "../../src/components/EmojiPicker";
import type { Conversation } from "../../src/domain/models";

function makeConversation(overrides: Partial<Conversation & { id: string }> = {}): Conversation & { id: string } {
  const now = Timestamp.fromMillis(1_760_000_000_000);
  return {
    id: "dm_ab",
    kind: "direct",
    title: "",
    memberIds: ["user-a", "user-b"],
    createdBy: "user-a",
    createdAt: now,
    updatedAt: now,
    lastMessageText: "Hello!",
    lastMessageId: "msg-2",
    lastMessageSenderId: "user-b",
    lastMessageAt: now,
    disappearingAfterSeconds: 0,
    ...overrides,
  };
}

describe("Startup connection resilience & diagnostics", () => {
  beforeEach(() => {
    clearConnectionDiagnostics();
    localStorage.clear();
  });

  it("retries transient connection errors with recovery and never retries permanent permission errors", async () => {
    let transientCalls = 0;
    const recovered = await runWithConnectionRecovery(async () => {
      transientCalls += 1;
      if (transientCalls < 3) {
        const err = new Error("offline") as Error & { code?: string };
        err.code = "firestore/unavailable";
        throw err;
      }
      return "ok";
    }, { stage: "account-check", maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 25, timeoutMs: 1000 });

    expect(recovered).toBe("ok");
    expect(transientCalls).toBe(3);

    let permanentCalls = 0;
    await expect(runWithConnectionRecovery(async () => {
      permanentCalls += 1;
      const err = new Error("denied") as Error & { code?: string };
      err.code = "permission-denied";
      throw err;
    }, { stage: "account-check", maxAttempts: 3, baseDelayMs: 10, timeoutMs: 1000 })).rejects.toThrow("denied");
    expect(permanentCalls).toBe(1);
    expect(isTransientConnectionError({ code: "deadline-exceeded" })).toBe(true);
    expect(isTransientConnectionError({ code: "permission-denied" })).toBe(false);
  });

  it("serializes concurrent token refresh requests per user and redacts tokens in diagnostics", async () => {
    const getIdToken = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return "fresh-jwt";
    });
    const fakeUser = { uid: "uid-single-flight", getIdToken } as unknown as User;

    const results = await Promise.all([
      refreshAuthTokenSafely(fakeUser, { forceRefresh: true }),
      refreshAuthTokenSafely(fakeUser, { forceRefresh: true }),
      refreshAuthTokenSafely(fakeUser, { forceRefresh: true }),
    ]);

    expect(results).toEqual(["fresh-jwt", "fresh-jwt", "fresh-jwt"]);
    expect(getIdToken).toHaveBeenCalledTimes(1);

    recordConnectionDiagnostic({
      stage: "token-refresh",
      status: "error",
      attempt: 1,
      durationMs: 12,
      code: "test",
      message: "failed at https://example.test?access_token=secret123",
    });
    const logs = getRecentConnectionDiagnostics();
    expect(logs.at(-1)?.message).not.toContain("secret123");
  });
});

describe("Real-time notification decision engine", () => {
  const defaultPrefs = { notificationsEnabled: true, inAppNotifications: true, showMessagePreview: true };

  it("seeds baseline silently and catches new/reconnected unread messages without duplicates", () => {
    const conv = makeConversation();

    // First session seed stays silent
    const seedDecision = evaluateConversationNotification({
      userId: "user-a",
      conversation: conv,
      activeConversationId: "",
      visibilityState: "visible",
      preferences: defaultPrefs,
      notifiedMap: {},
      hasBaseline: false,
      localMuted: false,
    });
    expect(seedDecision.shouldNotify).toBe(false);
    expect(seedDecision.shouldMarkHandled).toBe(true);

    // After baseline exists (including reconnect / reload catching up), unread msg-2 notifies once
    const notifyDecision = evaluateConversationNotification({
      userId: "user-a",
      conversation: conv,
      activeConversationId: "other-chat",
      visibilityState: "visible",
      preferences: defaultPrefs,
      notifiedMap: { dm_ab: "msg-1" },
      hasBaseline: true,
      localMuted: false,
    });
    expect(notifyDecision.shouldNotify).toBe(true);

    // Same message ID never duplicates
    const dupDecision = evaluateConversationNotification({
      userId: "user-a",
      conversation: conv,
      activeConversationId: "other-chat",
      visibilityState: "visible",
      preferences: defaultPrefs,
      notifiedMap: { dm_ab: "msg-2" },
      hasBaseline: true,
      localMuted: false,
    });
    expect(dupDecision.shouldNotify).toBe(false);
  });

  it("never notifies own messages, muted chats, deleted messages, or currently visible active thread", () => {
    expect(evaluateConversationNotification({
      userId: "user-a",
      conversation: makeConversation({ lastMessageSenderId: "user-a" }),
      activeConversationId: "",
      visibilityState: "visible",
      preferences: defaultPrefs,
      notifiedMap: { dm_ab: "msg-1" },
      hasBaseline: true,
      localMuted: false,
    }).shouldNotify).toBe(false);

    expect(evaluateConversationNotification({
      userId: "user-a",
      conversation: makeConversation(),
      activeConversationId: "",
      visibilityState: "visible",
      preferences: defaultPrefs,
      notifiedMap: { dm_ab: "msg-1" },
      hasBaseline: true,
      localMuted: true,
    }).shouldNotify).toBe(false);

    expect(evaluateConversationNotification({
      userId: "user-a",
      conversation: makeConversation({ lastMessageText: "Message deleted" }),
      activeConversationId: "",
      visibilityState: "visible",
      preferences: defaultPrefs,
      notifiedMap: { dm_ab: "msg-1" },
      hasBaseline: true,
      localMuted: false,
    }).shouldNotify).toBe(false);

    expect(evaluateConversationNotification({
      userId: "user-a",
      conversation: makeConversation(),
      activeConversationId: "dm_ab",
      visibilityState: "visible",
      preferences: defaultPrefs,
      notifiedMap: { dm_ab: "msg-1" },
      hasBaseline: true,
      localMuted: false,
    }).shouldNotify).toBe(false);

    expect(formatNotificationPreview("Private text", false)).toBe("New message");
    expect(formatNotificationPreview("Private text", true)).toBe("Private text");
  });
});

describe("Google profile photos & AvatarBadge fallback", () => {
  it("validates googleusercontent HTTPS URLs strictly and falls back on error", () => {
    const validUrl = "https://lh3.googleusercontent.com/a/ACg8ocKtestAvatarPhoto=s96-c";
    expect(isValidGooglePhotoUrl(validUrl)).toBe(true);
    expect(isValidGooglePhotoUrl("javascript:alert(1)")).toBe(false);
    expect(isValidGooglePhotoUrl("https://evil.example.com/avatar.png")).toBe(false);

    expect(resolveAvatarSource({ avatarSource: "google", googlePhotoUrl: validUrl })).toBe("google");
    expect(resolveAvatarSource({ avatarSource: "google", googlePhotoUrl: "http://insecure.googleusercontent.com/a" })).toBe("emoji");

    const info = extractGoogleProfileInfo({
      uid: "u1",
      email: "user@gmail.com",
      photoURL: validUrl,
      providerData: [{ providerId: "google.com", uid: "g1", displayName: "User", email: "user@gmail.com", phoneNumber: null, photoURL: validUrl }],
    } as unknown as User);
    expect(info).toEqual({ connected: true, email: "user@gmail.com", photoUrl: validUrl });

    const { container } = render(
      <AvatarBadge avatarSource="google" googlePhotoUrl={validUrl} emoji="🦊" />,
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(validUrl);
    fireEvent.error(img!);
    expect(container.textContent).toBe("🦊");
  });
});

describe("Comprehensive Unicode EmojiPicker", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("loads standard Unicode emoji dataset across all categories with search, recents, and skin tones", async () => {
    const dataset = await loadEmojiDataset();
    expect(dataset.length).toBeGreaterThan(1500);
    const groups = new Set(dataset.map((item) => item.group));
    for (const expectedGroup of [0, 1, 3, 4, 5, 6, 7, 8, 9]) {
      expect(groups.has(expectedGroup)).toBe(true);
    }

    const waving = dataset.find((item) => item.unicode === "👋");
    expect(waving?.skins?.length).toBe(5);
    expect(resolveEmojiWithSkinTone(waving!, 3)).toBe("👋🏽");

    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<EmojiPicker userId="picker-user" onSelect={onSelect} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Insert grinning face" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("radio", { name: "Medium skin tone" }));
    await user.click(screen.getByRole("tab", { name: "People & Gestures" }));
    const wavingBtn = await screen.findByRole("button", { name: "Insert waving hand" });
    await user.click(wavingBtn);
    expect(onSelect).toHaveBeenCalledWith("👋🏽");

    await user.type(screen.getByRole("searchbox", { name: "Search emojis" }), "rocket");
    const rocketButton = await screen.findByRole("button", { name: "Insert rocket" });
    await user.click(rocketButton);
    expect(onSelect).toHaveBeenCalledWith("🚀");
  }, 15_000);
});
