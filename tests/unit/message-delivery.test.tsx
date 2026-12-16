import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Timestamp } from "firebase/firestore";
import type { User } from "firebase/auth";
import { clearConnectionDiagnostics, getRecentConnectionDiagnostics } from "../../src/firebase/connection";
import { resetOutboxStore } from "../../src/firebase/outbox";

const deliveryMocks = vi.hoisted(() => ({
  sendShouldReject: false,
  sendCalls: [] as Array<{ conversationId: string; userId: string; text: string; options?: { messageId?: string; isRetry?: boolean } }>,
  onMessagesCallback: null as ((msgs: unknown[]) => void) | null,
  onConversationsCallback: null as ((items: unknown[]) => void) | null,
  latestMessageCallback: null as ((message: unknown) => void) | null,
  latestMessageId: null as string | null,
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

const authValue = {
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

const appShellValue = {
  railSection: "messages" as const,
  setRailSection: () => undefined,
  isCompactViewport: false,
  avatar: "🙂",
  profile: { displayName: "Alice", username: "alice", profileAvatar: "🙂" },
  username: "alice",
  displayName: "Alice",
};

vi.mock("../../src/context/AuthContext", () => ({
  useAuth: () => authValue,
}));

vi.mock("../../src/app/AppFrame", () => ({
  AccountMenuSlot: () => null,
  dispatchNotificationPreferencesChanged: () => undefined,
  useAppShell: () => appShellValue,
}));

vi.mock("../../src/firebase/firestore", () => ({
  changeUsername: async () => undefined,
  checkDirectUsername: async () => "found",
  checkUsernameAvailability: async () => "available",
  collectGroupNoteConnections: () => [],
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
  sendMessage: vi.fn(async (conversationId: string, userId: string, text: string, _replyTo?: unknown, options?: { messageId?: string; isRetry?: boolean }) => {
    deliveryMocks.sendCalls.push({ conversationId, userId, text, options });
    if (deliveryMocks.sendShouldReject) {
      throw new Error("Simulated Firestore network timeout.");
    }
    return { messageId: options?.messageId ?? "fallback", deduplicated: false };
  }),
  subscribeMessageById: (_conversationId: string, messageId: string, cb: (message: unknown) => void) => {
    deliveryMocks.latestMessageId = messageId;
    deliveryMocks.latestMessageCallback = cb;
    return () => undefined;
  },
  subscribeConnectedNotes: (_u: unknown, _c: unknown, cb: (n: Record<string, never>) => void) => { cb({}); return () => undefined; },
  subscribeConversations: (_uid: string, cb: (items: unknown[]) => void) => {
    const items = [{
      id: "dm_ab",
      kind: "direct",
      title: "",
      memberIds: ["user-a", "peer-b"],
      createdBy: "user-a",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastMessageText: "",
      lastMessageId: null,
      lastMessageSenderId: "",
      lastMessageAt: null,
      disappearingAfterSeconds: 0,
    }];
    deliveryMocks.onConversationsCallback = cb;
    cb(items);
    return () => undefined;
  },
  subscribeConversationReadReceipts: (_id: string, cb: (r: Record<string, never>) => void) => { cb({}); return () => undefined; },
  subscribeMessages: (_id: string, _exp: number, cb: (msgs: unknown[]) => void) => {
    deliveryMocks.onMessagesCallback = cb;
    cb([]);
    return () => undefined;
  },
  subscribeConversationViewStates: (_ids: string[], _uid: string, cb: (s: Record<string, never>) => void) => { cb({}); return () => undefined; },
  syncNoteConnections: async () => undefined,
  updateDisappearingDuration: async () => undefined,
  updateUserProfile: async () => undefined,
}));

import { ChatPage } from "../../src/app/pages";

beforeEach(() => {
  window.localStorage.clear();
  clearConnectionDiagnostics();
  resetOutboxStore();
  deliveryMocks.sendShouldReject = false;
  deliveryMocks.sendCalls = [];
  deliveryMocks.onMessagesCallback = null;
  deliveryMocks.onConversationsCallback = null;
  deliveryMocks.latestMessageCallback = null;
  deliveryMocks.latestMessageId = null;
});

function renderChatRoute() {
  return render(
    <MemoryRouter initialEntries={["/app/chat/dm_ab"]}>
      <Routes>
        <Route path="/app/chat/:conversationId" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("Message delivery outbox, failed state, and idempotent retry", () => {
  it("loads the actual latest Firestore message when the bounded conversation query omits its document", async () => {
    renderChatRoute();

    const text = "Persisted message missing from the history query";
    await waitFor(() => expect(deliveryMocks.onConversationsCallback).not.toBeNull());
    deliveryMocks.onConversationsCallback?.([{
      id: "dm_ab",
      kind: "direct",
      title: "",
      memberIds: ["user-a", "peer-b"],
      createdBy: "user-a",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      lastMessageText: text,
      lastMessageId: "m_latest",
      lastMessageSenderId: "peer-b",
      lastMessageAt: Timestamp.now(),
      disappearingAfterSeconds: 0,
    }]);

    await waitFor(() => expect(deliveryMocks.latestMessageId).toBe("m_latest"));
    expect(document.querySelector(".message-list .message-bubble-text")).toBeNull();

    deliveryMocks.latestMessageCallback?.(null);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be loaded/i);

    deliveryMocks.latestMessageCallback?.({
      id: "m_latest",
      senderId: "peer-b",
      text,
      createdAt: Timestamp.now(),
      neverExpires: true,
      expiresAt: null,
      pendingSync: false,
    });

    await waitFor(() => {
      expect(document.querySelector(".message-list .message-bubble-text")?.textContent).toBe(text);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves failed messages in chat outbox without corrupting next drafts and reuses the same messageId on retry", async () => {
    const user = userEvent.setup();
    deliveryMocks.sendShouldReject = true;
    const view = renderChatRoute();

    const composer = await screen.findByRole("textbox", { name: "Message..." });
    await user.type(composer, "First important message");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    // Even when failed, the message stays visible in outbox with Retry & Remove and does NOT block typing next message.
    await expect(screen.findByRole("button", { name: "Retry" })).resolves.toBeInTheDocument();
    expect(screen.getByText("First important message")).toBeInTheDocument();
    expect(composer).toHaveValue("");

    const firstId = deliveryMocks.sendCalls[0]?.options?.messageId;
    expect(firstId).toBeTruthy();

    // Unmount and remount (simulating app background/reopen) keeps the failed message recoverable.
    view.unmount();
    deliveryMocks.sendShouldReject = false;
    renderChatRoute();

    expect(await screen.findByText("First important message")).toBeInTheDocument();
    const retryBtn = await screen.findByRole("button", { name: "Retry" });
    await user.click(retryBtn);

    await waitFor(() => expect(deliveryMocks.sendCalls.length).toBe(2));
    expect(deliveryMocks.sendCalls[1]?.options?.messageId).toBe(firstId);
    expect(deliveryMocks.sendCalls[1]?.options?.isRetry).toBe(true);

    // Server confirmation reconciles and clears the outbox bubble when Firestore emits persisted message.
    deliveryMocks.onMessagesCallback?.([{
      id: firstId,
      senderId: "user-a",
      text: "First important message",
      createdAt: Timestamp.now(),
      neverExpires: true,
      expiresAt: null,
      pendingSync: false,
    }]);

    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument());
    expect(screen.getAllByText("First important message")).toHaveLength(1);

    // Diagnostics never log private message text.
    const serializedDiagnostics = JSON.stringify(getRecentConnectionDiagnostics());
    expect(serializedDiagnostics).not.toContain("First important message");
  });
});
