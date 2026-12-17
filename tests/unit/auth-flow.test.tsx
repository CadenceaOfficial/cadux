import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { User } from "firebase/auth";

const mocks = vi.hoisted(() => ({
  authCallback: null as null | ((user: User | null) => void),
  currentUser: null as User | null,
  autoDispatch: true,
  onboarded: false,
  deletionPending: false,
  profileHasUsername: true,
  firestoreError: null as Error | null,
  completeOnboarding: vi.fn(async () => undefined),
  checkUsernameAvailability: vi.fn(async (): Promise<"available" | "taken"> => "available"),
  saveNotificationToken: vi.fn(async () => undefined),
  removeNotificationToken: vi.fn(async () => undefined),
  signOutCadux: vi.fn(async () => undefined),
}));

vi.mock("../../src/firebase/client", () => ({
  app: null,
  firebaseReady: true,
  firebaseConfigError: null,
  firebaseWebConfig: {
    apiKey: "test-api-key",
    authDomain: "test.firebaseapp.com",
    projectId: "test-project",
    appId: "1:123:web:test",
    messagingSenderId: "123",
  },
  appCheckStatus: "not-configured",
  emulatorRequested: false,
  requireFirestore: () => ({}),
}));

vi.mock("../../src/firebase/auth", () => ({
  observeAuth: (callback: (user: User | null) => void) => {
    mocks.authCallback = callback;
    if (mocks.autoDispatch) queueMicrotask(() => callback(mocks.currentUser));
    return () => { mocks.authCallback = null; };
  },
  signInWithGoogle: async () => {
    mocks.currentUser = { uid: "new-adult", displayName: "New Adult", email: "adult@example.test" } as User;
    mocks.authCallback?.(mocks.currentUser);
    return mocks.currentUser;
  },
  signOutCadux: async () => {
    await mocks.signOutCadux();
    mocks.currentUser = null;
    mocks.authCallback?.(null);
  },
  extractGoogleProfileInfo: () => ({ connected: false, email: null, photoUrl: null }),
  connectGoogleAccountForPhoto: async () => ({ connected: false, email: null, photoUrl: null }),
  reauthenticateWithGoogle: async () => undefined,
}));

vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, collection: string, id: string) => ({ collection, id }),
  getDoc: async (reference: { collection: string; id: string }) => {
    if (mocks.firestoreError) throw mocks.firestoreError;
    const exists = mocks.onboarded;
    if (reference.collection === "user_private") {
      return { exists: () => exists, data: () => ({ adultSelfDeclaration: true }) };
    }
    if (reference.collection === "profiles") {
      return { exists: () => exists, data: () => mocks.profileHasUsername ? ({ username: "existingmember" }) : ({ displayName: "Existing member" }) };
    }
    return {
      exists: () => exists,
      data: () => ({ accepted: true, policyVersion: "terms-draft-1", policyHash: "7be090b99578b97bcbe2acecea7d318be81def50677e111eaedb47bdd88d9aaa" }),
    };
  },
}));

vi.mock("../../src/firebase/firestore", () => ({
  acceptanceDocumentId: (uid: string) => `${uid}_terms_terms-draft-1`,
  checkUsernameAvailability: mocks.checkUsernameAvailability,
  changeUsername: async () => { mocks.profileHasUsername = true; },
  completeOnboarding: mocks.completeOnboarding,
  getUserSettings: async () => null,
  subscribeConversations: (_uid: string, onValue: (items: never[]) => void) => { onValue([]); return () => undefined; },
  subscribeConversationReadReceipts: () => () => undefined,
  subscribeConversationViewStates: () => () => undefined,
  subscribeMessages: () => () => undefined,
  markConversationRead: async () => undefined,
  createDirectConversation: async () => "new-conversation",
  createGroupConversation: async () => "new-group",
  deleteMessage: async () => undefined,
  getUserProfile: async () => null,
  subscribeUserProfile: () => () => undefined,
  saveTheme: async () => undefined,
  saveNotificationSettings: async () => undefined,
  saveNotificationToken: mocks.saveNotificationToken,
  removeNotificationToken: mocks.removeNotificationToken,
  saveConversationMuteState: async () => undefined,
  sendMessage: async () => undefined,
  collectNoteConnections: () => [],
  publishNote: async () => undefined,
  syncNoteConnections: async () => undefined,
  deleteNote: async () => undefined,
  subscribeConnectedNotes: () => () => undefined,
  updateDisappearingDuration: async () => undefined,
  updateUserProfile: async () => undefined,
  updateProfileAvatar: async () => undefined,
  updateGoogleProfileAvatar: async () => undefined,
}));

vi.mock("../../src/calls/callSignaling", () => ({
  allocateCallId: () => "mock-call-id-01",
  createCallRecord: async () => "mock-call-id-01",
  acceptCallRecord: async () => undefined,
  rejectCallRecord: async () => undefined,
  cancelCallRecord: async () => undefined,
  endCallRecord: async () => undefined,
  getCallRecord: async () => null,
  updateCallRestartOffer: async () => undefined,
  updateCallRestartAnswer: async () => undefined,
  publishCallIceCandidate: async () => undefined,
  subscribeUserCalls: (_uid: string, onValue: (calls: never[]) => void) => { onValue([]); return () => undefined; },
  subscribeCallHistoryVisibility: (_uid: string, onValue: (visibility: { clearedAtMs: number | null; hiddenCallIds: Set<string>; loaded: boolean }) => void) => {
    onValue({ clearedAtMs: null, hiddenCallIds: new Set(), loaded: true });
    return () => undefined;
  },
  hideCallHistoryEntry: async () => undefined,
  clearCallHistoryForUser: async () => undefined,
  subscribeCallRecord: () => () => undefined,
  subscribeRemoteIceCandidates: () => () => undefined,
}));

vi.mock("../../src/firebase/account-deletion", () => ({
  deleteCaduxAccount: vi.fn(async () => ({ deleted: true, processedConversationCount: 0 })),
  getCaduxAccountDeletionStatus: vi.fn(async () => ({ pending: mocks.deletionPending, status: mocks.deletionPending ? "pendingRetry" : null })),
}));

import App from "../../src/App";
import { ThemeProvider } from "../../src/context/ThemeContext";

function renderApp(path: string) {
  return render(<ThemeProvider><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></ThemeProvider>);
}

beforeEach(() => {
  mocks.authCallback = null;
  mocks.currentUser = null;
  mocks.autoDispatch = true;
  mocks.onboarded = false;
  mocks.profileHasUsername = true;
  mocks.deletionPending = false;
  mocks.firestoreError = null;
  mocks.onboarded = false;
  mocks.profileHasUsername = true;
  mocks.firestoreError = null;
  mocks.completeOnboarding.mockClear();
  mocks.completeOnboarding.mockImplementation(async () => { mocks.onboarded = true; });
  mocks.checkUsernameAvailability.mockClear();
  mocks.checkUsernameAvailability.mockImplementation(async () => "available");
  mocks.saveNotificationToken.mockClear();
  mocks.removeNotificationToken.mockClear();
  mocks.signOutCadux.mockClear();
});

describe("Cadux authentication and onboarding flow", () => {
  it("waits for auth restore, requires both consents, then enters chat and signs out", async () => {
    const user = userEvent.setup();
    mocks.autoDispatch = false;
    const app = renderApp("/app/chat");

    expect(await screen.findByText("Opening Cadux messaging")).toBeInTheDocument();
    expect(await screen.findByText("Checking your Cadux account", {}, { timeout: 10_000 })).toBeInTheDocument();
    await waitFor(() => expect(mocks.authCallback).toBeTypeOf("function"));
    mocks.authCallback?.(null);
    await user.click(await screen.findByRole("button", { name: "Continue with Google" }));
    expect(await screen.findByRole("heading", { name: "Set up your account." })).toBeInTheDocument();

    await user.type(screen.getByLabelText("Display name"), "New Adult");
    await user.type(screen.getByLabelText("Your username"), "newadult2050");
    expect(await screen.findByText("Username available.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "1990-01-01" } });
    const ageCheckbox = screen.getByLabelText("I confirm that I am at least 18 years old.");
    const termsCheckbox = screen.getByLabelText(/I have read and agree to the Cadux/);
    const continueButton = screen.getByRole("button", { name: "Continue to Cadux" });
    expect(continueButton).toBeDisabled();
    await user.click(ageCheckbox);
    expect(continueButton).toBeDisabled();
    await user.click(termsCheckbox);
    expect(continueButton).toBeEnabled();

    await user.click(continueButton);
    expect(mocks.completeOnboarding).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("heading", { name: "Your messages live here." })).toBeInTheDocument();
    app.unmount();
    mocks.autoDispatch = true;
    renderApp("/app/chat");
    expect(await screen.findByRole("heading", { name: "Your messages live here." })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open account menu" }));
    await user.click(screen.getByRole("menuitem", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Welcome to Cadux." })).toBeInTheDocument();
  }, 15_000);

  it("blocks under-18 dates even when both required checkboxes are selected", async () => {
    const user = userEvent.setup();
    renderApp("/app/login");
    await user.click(await screen.findByRole("button", { name: "Continue with Google" }));
    await screen.findByRole("heading", { name: "Set up your account." });

    await user.type(screen.getByLabelText("Display name"), "Young User");
    await user.type(screen.getByLabelText("Your username"), "younguser2012");
    await screen.findByText("Username available.");
    fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "2012-01-01" } });
    await user.click(screen.getByLabelText("I confirm that I am at least 18 years old."));
    await user.click(screen.getByLabelText(/I have read and agree to the Cadux/));

    expect(screen.getByText(/only available to people aged 18 and above/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue to Cadux" })).toBeDisabled();
    expect(mocks.completeOnboarding).not.toHaveBeenCalled();
  });

  it("shows username alternatives only after the chosen name is taken and lets the user confirm one", async () => {
    const user = userEvent.setup();
    mocks.checkUsernameAvailability.mockImplementationOnce(async () => "taken");
    renderApp("/app/login");
    await user.click(await screen.findByRole("button", { name: "Continue with Google" }));
    await screen.findByRole("heading", { name: "Set up your account." });
    await user.type(screen.getByLabelText("Display name"), "New Adult");
    await user.type(screen.getByLabelText("Your username"), "takenuser2050");
    expect(await screen.findByText("Username already taken. Choose a suggestion or edit your username.")).toBeInTheDocument();
    const suggestion = await screen.findByRole("button", { name: /^takenuser/ });
    await user.click(suggestion);
    expect(await screen.findByText("Username available.")).toBeInTheDocument();
  });

  it("shows a Firestore verification error instead of silently returning to login", async () => {
    mocks.currentUser = { uid: "existing-user", displayName: "Member", email: "member@example.test" } as User;
    mocks.firestoreError = Object.assign(new Error("permission denied"), { code: "permission-denied" });
    renderApp("/app/chat");

    expect(await screen.findByText(/Firestore denied the onboarding check/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry account check" })).toBeEnabled();
    expect(within(screen.getByRole("alert")).getByRole("button", { name: "Sign out" })).toBeEnabled();
  });

  it("keeps a partially deleted account blocked and offers trusted deletion recovery", async () => {
    mocks.currentUser = { uid: "pending-delete-user", displayName: "Member", email: "member@example.test" } as User;
    mocks.onboarded = true;
    mocks.deletionPending = true;
    mocks.firestoreError = Object.assign(new Error("permission denied"), { code: "permission-denied" });
    renderApp("/app/chat");

    expect(await screen.findByRole("heading", { name: "Account deletion is in progress" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume account deletion" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeEnabled();
    expect(screen.queryByRole("heading", { name: "Your messages live here." })).not.toBeInTheDocument();
  });

  it("routes an already onboarded user directly to chat after auth restoration", async () => {
    mocks.currentUser = { uid: "existing-user", displayName: "Member", email: "member@example.test" } as User;
    mocks.onboarded = true;
    renderApp("/app/chat");

    await waitFor(() => expect(screen.getByRole("heading", { name: "Your messages live here." })).toBeInTheDocument());
    expect(screen.queryByRole("heading", { name: "Welcome to Cadux." })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Set up your account." })).not.toBeInTheDocument();
  });

  it("requires an older account without a username to choose one without repeating consent", async () => {
    const user = userEvent.setup();
    mocks.currentUser = { uid: "legacy-user", displayName: "Existing member", email: "legacy@example.test" } as User;
    mocks.onboarded = true;
    mocks.profileHasUsername = false;
    renderApp("/app/chat");

    expect(await screen.findByRole("heading", { name: "Choose your username." })).toBeInTheDocument();
    expect(screen.queryByLabelText("Date of birth")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/I have read and agree to the Cadux/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Your username"), "legacyuser2050");
    expect(await screen.findByText("Username available.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save username" }));
    expect(await screen.findByRole("heading", { name: "Your messages live here." })).toBeInTheDocument();
  });

  it("removes remembered push tokens before signing out so notifications never leak after logout or rotation", async () => {
    const { persistDevicePushToken, unregisterCurrentDevicePushToken } = await import("../../src/notifications/messageNotifications");
    const callOrder: string[] = [];
    mocks.removeNotificationToken.mockImplementation(async () => {
      callOrder.push("removeNotificationToken");
    });
    mocks.signOutCadux.mockImplementation(async () => {
      callOrder.push("signOutCadux");
    });

    await persistDevicePushToken("existing-user", "tok-old-1", "android");
    await persistDevicePushToken("existing-user", "tok-new-2", "android");
    expect(mocks.saveNotificationToken).toHaveBeenNthCalledWith(1, "existing-user", "tok-old-1", "android");
    expect(mocks.saveNotificationToken).toHaveBeenNthCalledWith(2, "existing-user", "tok-new-2", "android");
    expect(mocks.removeNotificationToken).toHaveBeenCalledWith("existing-user", "tok-old-1");

    mocks.removeNotificationToken.mockClear();
    mocks.currentUser = { uid: "existing-user", displayName: "Member", email: "member@example.test" } as User;
    mocks.onboarded = true;
    renderApp("/app/chat");
    await screen.findByRole("heading", { name: "Your messages live here." });

    const menuTrigger = screen.getByRole("button", { name: /Open account menu/i });
    await userEvent.setup().click(menuTrigger);
    await userEvent.setup().click(await screen.findByRole("menuitem", { name: /Sign out/i }));

    await waitFor(() => expect(mocks.signOutCadux).toHaveBeenCalledTimes(1));
    expect(mocks.removeNotificationToken).toHaveBeenCalledWith("existing-user", "tok-new-2");
    expect(callOrder.indexOf("removeNotificationToken")).toBeGreaterThan(-1);
    expect(callOrder.indexOf("removeNotificationToken")).toBeLessThan(callOrder.indexOf("signOutCadux"));

    await unregisterCurrentDevicePushToken("existing-user");
  });
});
