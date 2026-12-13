import { beforeEach, describe, expect, it, vi } from "vitest";

const firestoreMocks = vi.hoisted(() => ({
  queryPlan: null as { constraints: unknown[] } | null,
  docs: [] as Array<{ id: string; data: () => Record<string, unknown> }>,
  query: vi.fn((...args: unknown[]) => {
    const constraints = args.slice(1);
    firestoreMocks.queryPlan = { constraints };
    return { constraints };
  }),
  onSnapshot: vi.fn((_query: unknown, next: (snapshot: { docs: typeof firestoreMocks.docs }) => void) => {
    next({ docs: firestoreMocks.docs });
    return vi.fn();
  }),
}));

vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, path: string) => ({ path }),
  where: (...args: unknown[]) => ({ kind: "where", args }),
  limit: (count: number) => ({ kind: "limit", count }),
  query: firestoreMocks.query,
  onSnapshot: firestoreMocks.onSnapshot,
}));

vi.mock("../../src/firebase/client", () => ({
  requireFirestore: () => ({ name: "test-db" }),
}));

import { subscribeConversations, subscribeMessages } from "../../src/firebase/firestore";

beforeEach(() => {
  firestoreMocks.queryPlan = null;
  firestoreMocks.docs = [];
  firestoreMocks.query.mockClear();
  firestoreMocks.onSnapshot.mockClear();
});

describe("Firestore chat query index requirements", () => {
  it("loads and sorts member conversations without requiring a composite index", () => {
    const old = { toMillis: () => 100 };
    const recent = { toMillis: () => 300 };
    firestoreMocks.docs = [
      { id: "older", data: () => ({ updatedAt: old }) },
      { id: "newer", data: () => ({ updatedAt: recent }) },
    ];
    const onValue = vi.fn();

    subscribeConversations("member-uid", onValue, vi.fn());

    expect(firestoreMocks.queryPlan?.constraints).toEqual([
      { kind: "where", args: ["memberIds", "array-contains", "member-uid"] },
      { kind: "limit", count: 50 },
    ]);
    expect(onValue.mock.calls[0][0].map((conversation: { id: string }) => conversation.id)).toEqual(["newer", "older"]);
  });

  it("loads permanent message history without a filter-and-order composite index", () => {
    subscribeMessages("dm_test", 0, vi.fn(), vi.fn());

    expect(firestoreMocks.queryPlan?.constraints).toEqual([
      { kind: "where", args: ["neverExpires", "==", true] },
      { kind: "limit", count: 100 },
    ]);
  });
});
