import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { User } from "firebase/auth";
import type { ChatMessage, Conversation, UserProfile } from "../../src/domain/models";

const mocks = vi.hoisted(() => {
  const convId = "dm_backup_test";
  const nowBase = Date.UTC(2026, 11, 16, 10, 0, 0);
  const makeTs = (ms: number) => ({
    toMillis: () => ms,
    toDate: () => new Date(ms),
    isEqual: (other: { toMillis?: () => number }) => other?.toMillis?.() === ms,
  });

  const seededMessages = Array.from({ length: 105 }, (_, idx): ChatMessage => ({
    id: `m_${String(idx).padStart(3, "0")}`,
    senderId: idx % 2 === 0 ? "user-a" : "peer-b",
    text: `Message body ${idx}`,
    createdAt: makeTs(nowBase + idx * 1000) as unknown as ChatMessage["createdAt"],
    neverExpires: true,
    expiresAt: null,
  }));

  let liveMessages: ChatMessage[] = [...seededMessages];
  const pruneCalls: string[][] = [];

  return {
    convId,
    nowBase,
    seededMessages,
    get liveMessages() {
      return liveMessages;
    },
    resetLiveMessages() {
      liveMessages = [...seededMessages];
      pruneCalls.length = 0;
    },
    pruneCalls,
    removePruned(ids: string[]) {
      pruneCalls.push(ids);
      const idSet = new Set(ids);
      liveMessages = liveMessages.filter((item) => !idSet.has(item.id));
    },
    appendMessage(index: number, explicitMs?: number) {
      const ts = explicitMs ?? (nowBase + index * 1000);
      liveMessages.push({
        id: `m_${String(index).padStart(3, "0")}`,
        senderId: index % 2 === 0 ? "user-a" : "peer-b",
        text: `Message body ${index}`,
        createdAt: makeTs(ts) as unknown as ChatMessage["createdAt"],
        neverExpires: true,
        expiresAt: null,
      });
    },
    deleteLiveMessage(id: string) {
      liveMessages = liveMessages.filter((item) => item.id !== id);
    },
    currentUser: { uid: "user-a", displayName: "Alice", email: "alice@example.test" } as unknown as User,
    listUserConversationsSnapshot: vi.fn(async (): Promise<Array<Conversation & { id: string }>> => [{
      id: convId,
      kind: "direct",
      title: "",
      memberIds: ["user-a", "peer-b"],
      createdBy: "user-a",
      createdAt: makeTs(nowBase) as unknown as Conversation["createdAt"],
      updatedAt: makeTs(nowBase + 104_000) as unknown as Conversation["updatedAt"],
      lastMessageId: "m_104",
      lastMessageText: "Message body 104",
      lastMessageSenderId: "user-a",
      lastMessageAt: makeTs(nowBase + 104_000) as unknown as Conversation["lastMessageAt"],
      disappearingAfterSeconds: 0,
    }]),
    fetchConversationMessagesHistory: vi.fn(async () => [...liveMessages]),
    getUserProfile: vi.fn(async (uid: string): Promise<UserProfile | null> => ({
      displayName: uid === "user-a" ? "Alice" : "Bob",
      username: uid === "user-a" ? "alice" : "bob",
      profileAvatar: uid === "user-a" ? "🙂" : "🦊",
      createdAt: makeTs(nowBase) as unknown as UserProfile["createdAt"],
      updatedAt: makeTs(nowBase) as unknown as UserProfile["updatedAt"],
    })),
    pruneArchivedOwnMessagesFromConversation: vi.fn(async (opts: {
      candidateOwnMessageIds: string[];
    }) => {
      const idSet = new Set(opts.candidateOwnMessageIds);
      liveMessages = liveMessages.filter((item) => !idSet.has(item.id));
      pruneCalls.push(opts.candidateOwnMessageIds);
      return { deletedCount: opts.candidateOwnMessageIds.length, errors: [] };
    }),
  };
});

vi.mock("../../src/firebase/client", () => ({
  app: null,
  auth: null,
  db: null,
  functions: null,
  appCheckStatus: "emulator",
  emulatorHost: "127.0.0.1",
  emulatorRequested: true,
  firebaseReady: true,
  firebaseConfigError: null,
  firebaseWebConfig: null,
  requireAuth: () => ({}),
  requireFirestore: () => ({}),
}));

vi.mock("../../src/firebase/firestore", async () => {
  const actual = await vi.importActual<typeof import("../../src/firebase/firestore")>("../../src/firebase/firestore");
  return {
    ...actual,
    listUserConversationsSnapshot: mocks.listUserConversationsSnapshot,
    fetchConversationMessagesHistory: mocks.fetchConversationMessagesHistory,
    getUserProfile: mocks.getUserProfile,
    pruneArchivedOwnMessagesFromConversation: mocks.pruneArchivedOwnMessagesFromConversation,
  };
});

vi.mock("../../src/context/AuthContext", () => ({
  useAuth: () => ({
    user: mocks.currentUser,
    accountStatus: "active",
    accountError: "",
    firebaseAvailable: true,
    isOnline: true,
    refreshAccount: async () => undefined,
    signIn: async () => undefined,
    signOut: async () => undefined,
  }),
}));

vi.mock("../../src/context/ThemeContext", () => ({
  useTheme: () => ({ theme: "dark" as const, setTheme: vi.fn() }),
}));

import { decryptBytesFromBackup, encryptBytesForBackup, generateBackupRecoveryKey } from "../../src/backup/backupCrypto";
import { computeNextBackupMs, createDefaultBackupSchedule } from "../../src/backup/backupScheduler";
import { connectGoogleDriveAccount } from "../../src/backup/googleDriveAuth";
import { EmulatorDriveSandboxTransport } from "../../src/backup/googleDriveClient";
import { restoreChatBackup, runChatBackup } from "../../src/backup/backupEngine";
import { getArchivedMessagesForConversation } from "../../src/backup/archiveStore";
import { StorageBackupSection } from "../../src/components/StorageBackupSection";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.resetLiveMessages();
  vi.clearAllMocks();
});

describe("Cadux Google Drive backup, scheduler, encryption, archiving, and restore", () => {
  it("handles daily, weekly, monthly short-month clamping, yearly Feb 29, and timezone changes accurately", () => {
    const base = createDefaultBackupSchedule();
    // Monthly day 31 in non-leap Feb 2026 clamps to Feb 28
    const feb2026 = computeNextBackupMs(
      { ...base, enabled: true, frequency: "monthly", dayOfMonth: 31, hour: 9, minute: 30, timezone: "UTC" },
      Date.UTC(2026, 1, 1, 0, 0, 0),
    );
    expect(new Date(feb2026!).toISOString()).toBe("2026-02-28T09:30:00.000Z");

    // Monthly day 31 in leap Feb 2028 clamps to Feb 29
    const feb2028 = computeNextBackupMs(
      { ...base, enabled: true, frequency: "monthly", dayOfMonth: 31, hour: 9, minute: 30, timezone: "UTC" },
      Date.UTC(2028, 1, 1, 0, 0, 0),
    );
    expect(new Date(feb2028!).toISOString()).toBe("2028-02-29T09:30:00.000Z");

    // Yearly Feb 29 runs Feb 28 in non-leap 2027 and Feb 29 in leap 2028
    const yearly2027 = computeNextBackupMs(
      { ...base, enabled: true, frequency: "yearly", month: 2, dayOfMonth: 29, hour: 12, minute: 0, timezone: "UTC" },
      Date.UTC(2026, 5, 1, 0, 0, 0),
    );
    expect(new Date(yearly2027!).toISOString()).toBe("2027-02-28T12:00:00.000Z");

    const yearly2028 = computeNextBackupMs(
      { ...base, enabled: true, frequency: "yearly", month: 2, dayOfMonth: 29, hour: 12, minute: 0, timezone: "UTC" },
      Date.UTC(2027, 5, 1, 0, 0, 0),
    );
    expect(new Date(yearly2028!).toISOString()).toBe("2028-02-29T12:00:00.000Z");

    // Asia/Kolkata is UTC+5:30 -> 08:30 IST = 03:00 UTC
    const istNext = computeNextBackupMs(
      { ...base, enabled: true, frequency: "daily", hour: 8, minute: 30, timezone: "Asia/Kolkata" },
      Date.UTC(2026, 11, 16, 1, 0, 0),
    );
    expect(new Date(istNext!).toISOString()).toBe("2026-12-16T03:00:00.000Z");
  });

  it("encrypts and decrypts backup payloads with AES-256-GCM and rejects wrong keys", async () => {
    const key = generateBackupRecoveryKey();
    const secretText = new TextEncoder().encode("Sensitive Cadux backup manifest");
    const envelope = await encryptBytesForBackup(secretText, key);

    const decrypted = await decryptBytesFromBackup(envelope, key);
    expect(new TextDecoder().decode(decrypted)).toBe("Sensitive Cadux backup manifest");

    await expect(decryptBytesFromBackup(envelope, "wrong-passphrase-123")).rejects.toThrow(/Incorrect backup passphrase/i);
  });

  it("backs up full >100 text history without deleting Firebase messages, supports incremental backups, and restores full chains without duplicates", async () => {
    await connectGoogleDriveAccount("user-a", { emailHint: "alice@example.test" });
    const transport = new EmulatorDriveSandboxTransport("user-a", "alice@example.test");
    const recoveryKey = "cadux-test-key-9999";

    const firstRun = await runChatBackup({
      uid: "user-a",
      passphrase: recoveryKey,
      autoArchiveEnabled: true,
      transportOverride: transport,
    });

    expect(firstRun.entry.verified).toBe(true);
    expect(firstRun.entry.encrypted).toBe(true);
    expect(firstRun.entry.incremental).toBe(false);
    expect(firstRun.entry.messageCount).toBe(105);
    // Shared Firebase history must never be deleted during backup
    expect(firstRun.archiveResult.archivedCount).toBe(0);
    expect(firstRun.archiveResult.retainedActiveCount).toBe(105);
    expect(mocks.pruneArchivedOwnMessagesFromConversation).not.toHaveBeenCalled();
    expect(mocks.liveMessages).toHaveLength(105);

    // Add newer messages after the base backup and run an incremental backup
    mocks.appendMessage(200);
    mocks.appendMessage(201);
    const incrementalRun = await runChatBackup({
      uid: "user-a",
      passphrase: recoveryKey,
      incrementalOnly: true,
      transportOverride: transport,
    });
    expect(incrementalRun.entry.incremental).toBe(true);
    expect(incrementalRun.entry.previousBackupId).toBe(firstRun.entry.backupId);
    expect(incrementalRun.entry.messageCount).toBe(2);
    expect(mocks.pruneArchivedOwnMessagesFromConversation).not.toHaveBeenCalled();

    // Restoring from the latest incremental backup walks the chain back to the base snapshot
    const restoredFirst = await restoreChatBackup({
      uid: "user-a",
      backupId: incrementalRun.entry.backupId,
      passphrase: recoveryKey,
      transportOverride: transport,
    });
    expect(restoredFirst.messagesLoaded).toBe(107);
    expect(restoredFirst.duplicatesSkipped).toBe(107);
    expect(restoredFirst.newMessagesAdded).toBe(0);

    // Identical-timestamp collision: m_202 shares exact timestamp of m_201, plus failed intermediate backup recovery
    const collidingMs = mocks.nowBase + 201 * 1000;
    mocks.appendMessage(202, collidingMs);

    const downloadSpy = vi.spyOn(transport, "downloadFileBytes").mockRejectedValueOnce(new Error("Transient mid-backup read error"));
    await expect(runChatBackup({
      uid: "user-a",
      passphrase: recoveryKey,
      incrementalOnly: true,
      transportOverride: transport,
    })).rejects.toThrow(/Transient mid-backup read error/i);
    downloadSpy.mockRestore();

    // Subsequent incremental backup must still recover m_202 (same ms as m_201) and link cleanly to incrementalRun
    const recoveryIncremental = await runChatBackup({
      uid: "user-a",
      passphrase: recoveryKey,
      incrementalOnly: true,
      transportOverride: transport,
    });
    expect(recoveryIncremental.entry.incremental).toBe(true);
    expect(recoveryIncremental.entry.previousBackupId).toBe(incrementalRun.entry.backupId);
    expect(recoveryIncremental.entry.messageCount).toBe(1);

    // Intentionally deleting m_005 from Firebase must prevent silent resurrection after full reconciliation
    mocks.deleteLiveMessage("m_005");
    await runChatBackup({
      uid: "user-a",
      passphrase: recoveryKey,
      incrementalOnly: false,
      transportOverride: transport,
    });
    await restoreChatBackup({
      uid: "user-a",
      backupId: firstRun.entry.backupId,
      passphrase: recoveryKey,
      transportOverride: transport,
    });
    const archivedThread = await getArchivedMessagesForConversation("user-a", mocks.convId);
    expect(archivedThread.some((item) => item.id === "m_005")).toBe(false);
    expect(archivedThread[0]?.id).toBe("m_000");
    expect(archivedThread.at(-1)?.id).toBe("m_202");
  });

  it("never deletes Firebase messages or corrupts index if Drive upload verification fails", async () => {
    await connectGoogleDriveAccount("user-a", { emailHint: "alice@example.test" });
    const brokenTransport = new EmulatorDriveSandboxTransport("user-a");
    vi.spyOn(brokenTransport, "downloadFileBytes").mockRejectedValue(new Error("Simulated Drive read-back corruption"));

    await expect(runChatBackup({
      uid: "user-a",
      autoArchiveEnabled: true,
      transportOverride: brokenTransport,
    })).rejects.toThrow(/Simulated Drive read-back corruption/i);

    expect(mocks.pruneArchivedOwnMessagesFromConversation).not.toHaveBeenCalled();
    expect(mocks.liveMessages).toHaveLength(105);
  });

  it("renders Settings Storage & Backup text-backup controls cleanly without shared Firestore pruning", async () => {
    render(<StorageBackupSection />);

    expect(screen.getByRole("heading", { name: "Storage & Backup" })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Enable automatic Firebase archiving" })).not.toBeInTheDocument();
    const connectBtn = screen.getByRole("button", { name: "Connect Google Account" });
    await waitFor(() => expect(connectBtn).toBeEnabled());
    fireEvent.click(connectBtn);

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/alice@example\.test/));

    fireEvent.click(screen.getByRole("button", { name: "Generate key" }));
    fireEvent.click(screen.getByRole("switch", { name: "Enable automatic backups" }));
    fireEvent.change(screen.getByLabelText("Frequency"), { target: { value: "yearly" } });
    expect(screen.getByLabelText("Month")).toBeInTheDocument();
    expect(screen.getByLabelText("Day of month")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back Up Now" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/105 messages/i), { timeout: 5000 });

    fireEvent.click(screen.getByRole("button", { name: "Back Up New Only" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/Incremental backup/i), { timeout: 5000 });

    fireEvent.click(screen.getByRole("button", { name: /Manage Backups/i }));
    expect(screen.getByRole("region", { name: "Manage Google Drive backups" })).toHaveTextContent(/Full/);

    fireEvent.click(screen.getByRole("button", { name: "Restore Backup" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/Restored 105 messages locally into Cadux/i), { timeout: 5000 });

    fireEvent.click(screen.getByRole("button", { name: "Disconnect Google Account" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Google Account" })).toBeInTheDocument());
  }, 10_000);
});
