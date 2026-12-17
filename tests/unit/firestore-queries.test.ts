import { beforeEach, describe, expect, it, vi } from "vitest";

const firestoreMocks = vi.hoisted(() => ({
  queryPlan: null as { constraints: unknown[] } | null,
  docs: [] as Array<{ id: string; data: () => Record<string, unknown> }>,
  query: vi.fn((...args: unknown[]) => {
    const constraints = args.slice(1);
    firestoreMocks.queryPlan = { constraints };
    return { constraints };
  }),
  onSnapshot: vi.fn((_query: unknown, optionsOrNext: unknown, nextOrError?: unknown) => {
    const next = typeof optionsOrNext === "function"
      ? (optionsOrNext as (snapshot: { docs: typeof firestoreMocks.docs }) => void)
      : (nextOrError as (snapshot: { docs: typeof firestoreMocks.docs }) => void);
    next({ docs: firestoreMocks.docs });
    return vi.fn();
  }),
}));

vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, ...path: string[]) => ({ path: path.join("/") }),
  collection: (_db: unknown, path: string) => ({ path }),
  where: (...args: unknown[]) => ({ kind: "where", args }),
  orderBy: (...args: unknown[]) => ({ kind: "orderBy", args }),
  limit: (count: number) => ({ kind: "limit", count }),
  query: firestoreMocks.query,
  onSnapshot: firestoreMocks.onSnapshot,
}));

vi.mock("../../src/firebase/client", () => ({
  requireFirestore: () => ({ name: "test-db" }),
}));

import {
  subscribeConversationViewStates,
  subscribeConversations,
  subscribeMessages,
} from "../../src/firebase/firestore";

beforeEach(() => {
  firestoreMocks.queryPlan = null;
  firestoreMocks.docs = [];
  firestoreMocks.query.mockClear();
  firestoreMocks.onSnapshot.mockClear();
});

describe("Firestore chat query index requirements", () => {
  it("loads member conversations and protects sidebar previews from unconfirmed pending writes", () => {
    const old = { toMillis: () => 100 };
    const recent = { toMillis: () => 300 };
    firestoreMocks.docs = [
      { id: "older", data: () => ({ updatedAt: old, lastMessageText: "Older confirmed", lastMessageId: "m1", lastMessageSenderId: "u1", lastMessageAt: old }) },
      { id: "newer", data: () => ({ updatedAt: recent, lastMessageText: "Confirmed latest", lastMessageId: "m2", lastMessageSenderId: "u2", lastMessageAt: recent }) },
      {
        id: "unconfirmed",
        metadata: { hasPendingWrites: true },
        data: () => ({ updatedAt: recent, lastMessageText: "Offline phantom preview", lastMessageId: "m3", lastMessageSenderId: "u1", lastMessageAt: recent }),
      } as unknown as { id: string; data: () => Record<string, unknown> },
    ];
    const onValue = vi.fn();

    subscribeConversations("member-uid", onValue, vi.fn());

    expect(firestoreMocks.queryPlan?.constraints).toEqual([
      { kind: "where", args: ["memberIds", "array-contains", "member-uid"] },
      { kind: "limit", count: 50 },
    ]);
    const list = onValue.mock.calls[0][0] as Array<{ id: string; lastMessageText: string; pendingSync?: boolean }>;
    expect(list.filter((c) => !c.pendingSync).map((c) => c.id)).toEqual(["newer", "older"]);
    expect(list.find((c) => c.id === "unconfirmed")?.lastMessageText).toBe("");
  });

  it("orders permanent message history by createdAt descending so threads over 100 messages never drop new sends", () => {
    firestoreMocks.docs = [
      { id: "msg-b", data: () => ({ text: "Second", neverExpires: true, createdAt: { toMillis: () => 200 } }) },
      { id: "msg-a", data: () => ({ text: "First", neverExpires: true, createdAt: { toMillis: () => 100 } }) },
    ];
    const onValue = vi.fn();
    subscribeMessages("dm_test", 0, onValue, vi.fn());

    expect(firestoreMocks.queryPlan?.constraints).toEqual([
      { kind: "where", args: ["neverExpires", "==", true] },
      { kind: "where", args: ["expiresAt", "==", null] },
      { kind: "orderBy", args: ["createdAt", "desc"] },
      { kind: "limit", count: 100 },
    ]);
    expect((onValue.mock.calls[0][0] as Array<{ id: string }>).map((m) => m.id)).toEqual(["msg-a", "msg-b"]);
  });

  it("keeps previously server-loaded chat access state available when the listener falls back to cache", () => {
    firestoreMocks.onSnapshot.mockImplementationOnce((_ref, _options, next) => {
      const receive = next as (snapshot: {
        exists: () => boolean;
        data: () => Record<string, unknown>;
        metadata: { fromCache: boolean };
      }) => void;
      const snapshot = {
        exists: () => true,
        data: () => ({ locked: false, deletedAt: null }),
        metadata: { fromCache: false },
      };
      receive(snapshot);
      receive({ ...snapshot, metadata: { fromCache: true } });
      return vi.fn();
    });

    const onValue = vi.fn();
    subscribeConversationViewStates(["dm_test"], "user-1", onValue, vi.fn());

    const states = onValue.mock.calls.at(-1)?.[0] as Record<string, { loaded: boolean }>;
    expect(states.dm_test.loaded).toBe(true);
  });
});
