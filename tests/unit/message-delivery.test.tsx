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
  viewStateCallback: null as ((states: Record<string, unknown>) => void) | null,
  memberState: null as Record<string, unknown> | null,
  saveLockCredential: vi.fn(async (_id: string, _uid: string, credential: { salt: string; verifier: string }) => {
    deliveryMocks.memberState = {
      loaded: true,
      locked: true,
      deletedAt: null,
      nicknames: {},
      hiddenMessageIds: [],
      lockSalt: credential.salt,
      lockVerifier: credential.verifier,
    };
    deliveryMocks.viewStateCallback?.({ dm_ab: deliveryMocks.memberState });
  }),
  removeLock: vi.fn(async () => {
    deliveryMocks.memberState = {
      ...deliveryMocks.memberState,
      locked: false,
      lockSalt: undefined,
      lockVerifier: undefined,
    };
    deliveryMocks.viewStateCallback?.({ dm_ab: deliveryMocks.memberState });
  }),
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
  saveConversationLockCredential: deliveryMocks.saveLockCredential,
  removeConversationLock: deliveryMocks.removeLock,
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
  subscribeConversationViewStates: (ids: string[], _uid: string, cb: (states: Record<string, unknown>) => void) => {
    deliveryMocks.viewStateCallback = cb;
    cb(Object.fromEntries(ids.map((id) => [id, deliveryMocks.memberState ?? {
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

vi.mock("../../src/domain/chatLock", () => ({
  createChatLockCredential: async () => ({
    salt: "0123456789abcdef0123456789abcdef",
    verifier: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  }),
  verifyChatLockPassword: async (_uid: string, _id: string, password: string) => password === "open sesame",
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
  deliveryMocks.viewStateCallback = null;
  deliveryMocks.memberState = null;
  deliveryMocks.saveLockCredential.mockClear();
  deliveryMocks.removeLock.mockClear();
});

function renderChatRoute() {
  return render(
    <MemoryRouter initialEntries={["/app/chat/dm_ab"]}>
      <Routes>
        <Route path="/app/chat/:conversationId?" element={<ChatPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("Message delivery outbox, failed state, and idempotent retry", () => {
  it("requires a per-chat password on every opening and relocks when the app backgrounds", async () => {
    const user = userEvent.setup();
    renderChatRoute();

    await waitFor(() => expect(document.querySelector(".conversation-list a.conversation-item")).not.toBeNull());
    const conversation = document.querySelector(".conversation-list a.conversation-item");
    if (!conversation) throw new Error("Conversation row was not rendered.");
    conversation.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }));
    await user.click(await screen.findByRole("menuitem", { name: "Lock Chat" }));
    await user.type(screen.getByLabelText("Chat password"), "open sesame");
    await user.type(screen.getByLabelText("Confirm password"), "open sesame");
    await user.click(screen.getByRole("button", { name: "Set password" }));

    await waitFor(() => expect(deliveryMocks.saveLockCredential).toHaveBeenCalledOnce());
    expect(await screen.findByRole("heading", { name: "Chat locked" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Unlock Chat" }));
    await user.type(screen.getByLabelText("Chat password"), "wrong password");
    await user.click(screen.getByRole("button", { name: "Unlock chat" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/incorrect chat password/i);
    await user.clear(screen.getByLabelText("Chat password"));
    await user.type(screen.getByLabelText("Chat password"), "open sesame");
    await user.click(screen.getByRole("button", { name: "Unlock chat" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Chat locked" })).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Back to conversations" }));
    const lockedConversation = document.querySelector(".locked-chat-item");
    if (!lockedConversation) throw new Error("Locked chat entry was not rendered after navigation.");
    await user.click(lockedConversation);
    expect(await screen.findByRole("dialog", { name: "Unlock chat" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Chat password"), "open sesame");
    await user.click(screen.getByRole("button", { name: "Unlock chat" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Chat locked" })).not.toBeInTheDocument());

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await screen.findByRole("heading", { name: "Chat locked" })).toBeInTheDocument();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });

    const lockedRow = document.querySelector(".locked-chat-item");
    if (!lockedRow) throw new Error("Locked chat entry was not rendered.");
    lockedRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove Lock" }));
    await user.type(screen.getByLabelText("Chat password"), "open sesame");
    await user.click(screen.getByRole("button", { name: "Remove lock" }));
    await waitFor(() => expect(deliveryMocks.removeLock).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Chat locked" })).not.toBeInTheDocument());
  });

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
