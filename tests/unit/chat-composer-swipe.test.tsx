import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Timestamp } from "firebase/firestore";
import type { User } from "firebase/auth";

const fakeTimestamp = (ms: number) => ({
  toMillis: () => ms,
  toDate: () => new Date(ms),
});

const chatMocks = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => undefined),
  messageFixtures: [
    {
      id: "msg-received-1",
      senderId: "peer-b",
      text: "Hey, are you free for lunch?",
      createdAtMs: 1_760_000_000_000,
    },
    {
      id: "msg-own-1",
      senderId: "user-a",
      text: "Yes! Let's meet at noon.",
      createdAtMs: 1_760_000_010_000,
    },
    {
      id: "msg-reply-deleted",
      senderId: "peer-b",
      text: "Here is a reply to a removed message",
      parentMessageId: "msg-gone-999",
      replyTo: {
        messageId: "msg-gone-999",
        senderId: "user-a",
        senderName: "You",
        textPreview: "Old deleted text",
      },
      createdAtMs: 1_760_000_020_000,
    },
  ],
}));

vi.mock("../../src/firebase/client", () => ({
  app: null,
  firebaseReady: true,
  firebaseConfigError: null,
  firebaseWebConfig: null,
  appCheckStatus: "not-configured",
  emulatorRequested: false,
  accountDeletionEnabled: false,
  requireFirestore: () => ({}),
}));

const stableAuthValue = {
  user: { uid: "user-a", displayName: "Alice", email: "alice@example.test", providerData: [] } as unknown as User,
  accountStatus: "active" as const,
  accountError: "",
  isOnline: true,
  connectionDiagnostics: [],
  firebaseAvailable: true,
  configurationError: null,
  signIn: async () => undefined,
  signOut: async () => undefined,
  refreshAccount: async () => "active" as const,
};

const stableAppShellValue = {
  railSection: "messages" as const,
  setRailSection: () => undefined,
  isCompactViewport: false,
  avatar: "🙂",
  profile: { displayName: "Alice", username: "alice", profileAvatar: "🙂" },
  username: "alice",
  displayName: "Alice",
};

vi.mock("../../src/context/AuthContext", () => ({
  useAuth: () => stableAuthValue,
}));

vi.mock("../../src/app/AppFrame", () => ({
  AccountMenuSlot: () => null,
  dispatchNotificationPreferencesChanged: () => undefined,
  useAppShell: () => stableAppShellValue,
}));

vi.mock("../../src/firebase/firestore", () => ({
  changeUsername: async () => undefined,
  checkDirectUsername: async () => "found",
  checkUsernameAvailability: async () => "available",
  collectNoteConnections: () => [],
  completeOnboarding: async () => undefined,
  createDirectConversation: async () => "dm_ab",
  createGroupConversation: async () => "grp_1",
  deleteMessage: async () => undefined,
  deleteNote: async () => undefined,
  getUserProfile: async (uid: string) => ({
    displayName: uid === "peer-b" ? "Bob" : "Alice",
    username: uid === "peer-b" ? "bob" : "alice",
    profileAvatar: uid === "peer-b" ? "🦊" : "🙂",
    accountStatus: "active",
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  }),
  getUserSettings: async () => null,
  hideMessageForMe: async () => true,
  markConversationRead: async () => true,
  publishNote: async () => undefined,
  removeConversationNickname: async () => undefined,
  saveConversationMuteState: async () => undefined,
  saveNotificationSettings: async () => undefined,
  saveNotificationToken: async () => undefined,
  subscribeUserProfile: () => () => undefined,
  updateGoogleProfileAvatar: async () => undefined,
  updateProfileAvatar: async () => undefined,
  saveConversationNickname: async () => undefined,
  saveTheme: async () => undefined,
  sendMessage: chatMocks.sendMessage,
  subscribeMessageById: () => () => undefined,
  subscribeConnectedNotes: (_u: unknown, _c: unknown, cb: (n: Record<string, never>) => void) => { cb({}); return () => undefined; },
  subscribeConversations: (_uid: string, cb: (items: unknown[]) => void) => {
    cb([{
      id: "dm_ab",
      kind: "direct",
      title: "",
      memberIds: ["user-a", "peer-b"],
      createdBy: "user-a",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastMessageText: "Here is a reply to a removed message",
      lastMessageId: "msg-reply-deleted",
      lastMessageSenderId: "peer-b",
      lastMessageAt: Timestamp.now(),
      disappearingAfterSeconds: 0,
    }]);
    return () => undefined;
  },
  subscribeConversationReadReceipts: (_id: string, cb: (r: Record<string, never>) => void) => { cb({}); return () => undefined; },
  subscribeMessages: (_id: string, _exp: number, cb: (msgs: unknown[]) => void) => {
    cb(chatMocks.messageFixtures.map((m) => ({
      ...m,
      createdAt: fakeTimestamp(m.createdAtMs),
      neverExpires: true,
      expiresAt: null,
    })));
    return () => undefined;
  },
  subscribeConversationViewStates: (ids: string[], _uid: string, cb: (states: Record<string, unknown>) => void) => {
    cb(Object.fromEntries(ids.map((id) => [id, {
      loaded: true,
      locked: false,
      deletedAt: null,
      nicknames: {},
      hiddenMessageIds: [],
    }])));
    return () => undefined;
  },
  syncNoteConnections: async () => undefined,
  updateDisappearingDuration: async () => undefined,
  updateUserProfile: async () => undefined,
}));

import { ChatPage } from "../../src/app/pages";

function renderChat() {
  return render(
    <MemoryRouter initialEntries={["/app/chat/dm_ab"]}>
      <Routes>
        <Route path="/app/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function swipePointer(target: Element, startX: number, startY: number, endX: number, endY: number) {
  fireEvent.touchStart(target, { touches: [{ identifier: 1, clientX: startX, clientY: startY }] });
  fireEvent.touchMove(target, { touches: [{ identifier: 1, clientX: (startX + endX) / 2, clientY: (startY + endY) / 2 }] });
  fireEvent.touchMove(target, { touches: [{ identifier: 1, clientX: endX, clientY: endY }] });
  fireEvent.touchEnd(target, { changedTouches: [{ identifier: 1, clientX: endX, clientY: endY }] });
}

describe("Chat swipe-to-reply, composer focus, and autocorrect", () => {
  beforeEach(() => {
    chatMocks.sendMessage.mockClear();
  });

  it("handles bidirectional swipe-to-reply gestures, vertical scroll guard, cancel, and deleted parent rendering", async () => {
    const user = userEvent.setup();
    renderChat();

    const receivedRow = await screen.findByText("Hey, are you free for lunch?");
    const receivedSwipe = receivedRow.closest(".message-swipe-container")!;
    const ownRow = screen.getByText("Yes! Let's meet at noon.");
    const ownSwipe = ownRow.closest(".message-swipe-container")!;

    // Wrong swipe directions & vertical scroll must NOT trigger reply
    swipePointer(receivedSwipe, 180, 100, 90, 102); // left on received
    expect(screen.queryByRole("region", { name: "Reply preview" })).not.toBeInTheDocument();

    swipePointer(receivedSwipe, 100, 100, 110, 190); // vertical scroll
    expect(screen.queryByRole("region", { name: "Reply preview" })).not.toBeInTheDocument();

    swipePointer(ownSwipe, 100, 100, 180, 102); // right on own
    expect(screen.queryByRole("region", { name: "Reply preview" })).not.toBeInTheDocument();

    // Right swipe on received triggers reply & focuses composer
    swipePointer(receivedSwipe, 60, 100, 140, 104);
    const preview = await screen.findByRole("region", { name: "Reply preview" });
    expect(preview).toHaveTextContent(/Replying to/i);
    expect(preview).toHaveTextContent("Hey, are you free for lunch?");
    const composer = screen.getByRole("textbox", { name: "Message..." });
    expect(document.activeElement).toBe(composer);

    // Cancel clears reply preview without sending
    await user.click(screen.getByRole("button", { name: "Cancel reply" }));
    expect(screen.queryByRole("region", { name: "Reply preview" })).not.toBeInTheDocument();
    expect(chatMocks.sendMessage).not.toHaveBeenCalled();

    // Left swipe on own triggers reply & sends with parent metadata
    swipePointer(ownSwipe, 220, 100, 140, 103);
    const ownPreview = await screen.findByRole("region", { name: "Reply preview" });
    expect(ownPreview).toHaveTextContent("Replying to You");

    await user.type(composer, "Sounds great! 🌮");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(chatMocks.sendMessage).toHaveBeenCalledTimes(1));
    expect(chatMocks.sendMessage).toHaveBeenCalledWith(
      "dm_ab",
      "user-a",
      "Sounds great! 🌮",
      expect.objectContaining({
        messageId: "msg-own-1",
        senderId: "user-a",
        textPreview: "Yes! Let's meet at noon.",
      }),
      expect.objectContaining({
        messageId: expect.any(String),
        isRetry: false,
      }),
    );

    // Gracefully indicates deleted original message without leaking old deleted text
    expect(screen.getByText("Original message was deleted")).toBeInTheDocument();
  });

  it("keeps composer focus active after sending and configures native autocorrect/IME attributes", async () => {
    const user = userEvent.setup();
    renderChat();

    const composer = await screen.findByRole("textbox", { name: "Message..." });
    expect(composer).toHaveAttribute("autocorrect", "on");
    expect(composer).toHaveAttribute("autocapitalize", "sentences");
    expect(composer).toHaveAttribute("spellcheck", "true");
    expect(composer).toHaveAttribute("enterkeyhint", "send");

    composer.focus();
    expect(document.activeElement).toBe(composer);

    await user.type(composer, "First message");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(composer).toHaveValue("");
    expect(document.activeElement).toBe(composer);

    await user.type(composer, "Second immediate message");
    expect(composer).toHaveValue("Second immediate message");
  });
});
