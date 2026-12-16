import type { MessageReplyMetadata } from "../domain/models";

export interface OutboxMessage {
  messageId: string;
  conversationId: string;
  senderId: string;
  text: string;
  replyTo: MessageReplyMetadata | null;
  createdAtMs: number;
  status: "sending" | "confirmed" | "failed";
  errorMessage?: string;
}

export type OutboxSendExecutor = (
  conversationId: string,
  userId: string,
  text: string,
  replyTo: MessageReplyMetadata | null,
  options: { messageId: string; disappearingAfterSeconds?: number; isRetry: boolean },
) => Promise<unknown>;

type OutboxListener = (items: OutboxMessage[]) => void;

const memoryStore = new Map<string, OutboxMessage[]>();
const listenersByUser = new Map<string, Set<OutboxListener>>();
const sendQueueByUser = new Map<string, Promise<void>>();

function storageKey(userId: string): string {
  return `cadux-outbox-${userId}`;
}

function loadPersistedOutbox(userId: string): OutboxMessage[] {
  if (!userId || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed
      .filter((item): item is OutboxMessage =>
        Boolean(item)
        && typeof item.messageId === "string"
        && typeof item.conversationId === "string"
        && typeof item.senderId === "string"
        && item.senderId === userId
        && typeof item.text === "string"
        && item.text.trim().length > 0
        && !(item.status === "confirmed" && now - Number(item.createdAtMs || 0) > 120_000),
      )
      .map((item) => item.status === "sending"
        ? {
            ...item,
            status: "failed" as const,
            errorMessage: "Delivery was interrupted before confirmation. Tap Retry.",
          }
        : item);
  } catch {
    return [];
  }
}

function persistOutbox(userId: string, items: OutboxMessage[]): void {
  if (!userId || typeof window === "undefined") return;
  try {
    const durable = items.filter((item) => item.senderId === userId && item.status !== "confirmed");
    if (durable.length === 0) {
      window.localStorage.removeItem(storageKey(userId));
      return;
    }
    window.localStorage.setItem(storageKey(userId), JSON.stringify(durable.slice(-40)));
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

function getOrLoadUserOutbox(userId: string): OutboxMessage[] {
  if (!userId) return [];
  const cached = memoryStore.get(userId);
  if (cached) return cached;
  const loaded = loadPersistedOutbox(userId);
  memoryStore.set(userId, loaded);
  return loaded;
}

function commitUserOutbox(userId: string, updater: (current: OutboxMessage[]) => OutboxMessage[]): void {
  if (!userId) return;
  const current = getOrLoadUserOutbox(userId);
  const next = updater(current);
  if (next === current) return;
  memoryStore.set(userId, next);
  persistOutbox(userId, next);
  const listeners = listenersByUser.get(userId);
  if (listeners) {
    listeners.forEach((listener) => listener(next));
  }
}

export function getOutboxMessages(userId: string): OutboxMessage[] {
  return getOrLoadUserOutbox(userId);
}

export function subscribeOutbox(userId: string, listener: OutboxListener): () => void {
  if (!userId) {
    listener([]);
    return () => undefined;
  }
  const set = listenersByUser.get(userId) ?? new Set<OutboxListener>();
  set.add(listener);
  listenersByUser.set(userId, set);
  listener(getOrLoadUserOutbox(userId));
  return () => {
    const current = listenersByUser.get(userId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByUser.delete(userId);
  };
}

export function reconcileOutboxWithServerMessages(
  userId: string,
  conversationId: string,
  confirmedIds: Set<string>,
): void {
  if (!userId || !conversationId || confirmedIds.size === 0) return;
  commitUserOutbox(userId, (current) => {
    const next = current.filter((item) => item.conversationId !== conversationId || !confirmedIds.has(item.messageId));
    return next.length === current.length ? current : next;
  });
}

export function removeOutboxMessage(userId: string, messageId: string): void {
  if (!userId || !messageId) return;
  commitUserOutbox(userId, (current) => {
    const next = current.filter((item) => item.messageId !== messageId);
    return next.length === current.length ? current : next;
  });
}

export function enqueueOutboxSend(params: {
  item: OutboxMessage;
  isRetry: boolean;
  disappearingAfterSeconds?: number;
  sendFn: OutboxSendExecutor;
  formatError: (caught: unknown) => string;
  onSuccess?: () => void;
  onFailure?: (reason: string) => void;
}): void {
  const { item, isRetry, disappearingAfterSeconds, sendFn, formatError, onSuccess, onFailure } = params;
  const userId = item.senderId;

  commitUserOutbox(userId, (current) => {
    const exists = current.some((entry) => entry.messageId === item.messageId);
    if (!exists) return [...current, item];
    return current.map((entry) =>
      entry.messageId === item.messageId
        ? { ...entry, status: "sending", errorMessage: undefined }
        : entry,
    );
  });

  const prevQueue = sendQueueByUser.get(userId) ?? Promise.resolve();
  const nextQueue = prevQueue
    .catch(() => undefined)
    .then(async () => {
      try {
        await sendFn(item.conversationId, item.senderId, item.text, item.replyTo, {
          messageId: item.messageId,
          disappearingAfterSeconds,
          isRetry,
        });
        commitUserOutbox(userId, (current) =>
          current.map((entry) =>
            entry.messageId === item.messageId
              ? { ...entry, status: "confirmed", errorMessage: undefined }
              : entry,
          ),
        );
        onSuccess?.();
      } catch (caught) {
        const reason = formatError(caught);
        commitUserOutbox(userId, (current) =>
          current.map((entry) =>
            entry.messageId === item.messageId
              ? { ...entry, status: "failed", errorMessage: reason }
              : entry,
          ),
        );
        onFailure?.(reason);
      }
    });
  sendQueueByUser.set(userId, nextQueue);
}

export function resetOutboxStore(): void {
  memoryStore.clear();
  listenersByUser.clear();
  sendQueueByUser.clear();
}
