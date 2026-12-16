import type {
  FirestoreCallDocument,
  FirestoreCallerProfile,
  FirestoreNotificationTokenRecord,
} from "./types";

const FIRESTORE_API_BASE = "https://firestore.googleapis.com/v1";

interface FirestoreValue {
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  nullValue?: null;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
}

interface RawFirestoreDocument {
  name?: string;
  createTime?: string;
  updateTime?: string;
  fields?: Record<string, FirestoreValue>;
}

function decodeValue(value: FirestoreValue | undefined): unknown {
  if (!value || typeof value !== "object") return undefined;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.booleanValue !== undefined) return value.booleanValue;
  if (value.integerValue !== undefined) return Number(value.integerValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.timestampValue !== undefined) return value.timestampValue;
  if (value.nullValue !== undefined) return null;
  if (value.arrayValue) {
    return Array.isArray(value.arrayValue.values) ? value.arrayValue.values.map(decodeValue) : [];
  }
  if (value.mapValue) {
    return decodeFields(value.mapValue.fields);
  }
  return undefined;
}

export function decodeFields(fields: Record<string, FirestoreValue> | undefined): Record<string, unknown> {
  if (!fields || typeof fields !== "object") return {};
  const result: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(fields)) {
    result[key] = decodeValue(rawValue);
  }
  return result;
}

function encodeDocumentPath(projectId: string, docPath: string): string {
  const segments = docPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return `${FIRESTORE_API_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${segments}`;
}

function documentResourceName(projectId: string, docPath: string): string {
  const cleanSegments = docPath.split("/").filter(Boolean).join("/");
  return `projects/${projectId}/databases/(default)/documents/${cleanSegments}`;
}

export async function getFirestoreDocument(
  projectId: string,
  accessToken: string,
  docPath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ exists: boolean; name: string; createTime?: string; data: Record<string, unknown> }> {
  const response = await fetchImpl(encodeDocumentPath(projectId, docPath), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });

  if (response.status === 404) {
    return { exists: false, name: documentResourceName(projectId, docPath), data: {} };
  }
  if (!response.ok) {
    throw new Error(`firestore_get_http_${response.status}`);
  }
  const raw = (await response.json()) as RawFirestoreDocument;
  return {
    exists: true,
    name: raw.name ?? documentResourceName(projectId, docPath),
    createTime: raw.createTime,
    data: decodeFields(raw.fields),
  };
}

export function parseCallDocument(
  callId: string,
  doc: { exists: boolean; createTime?: string; data: Record<string, unknown> },
): FirestoreCallDocument | null {
  if (!doc.exists) return null;
  const data = doc.data;
  const callerId = typeof data.callerId === "string" ? data.callerId.trim() : "";
  const calleeId = typeof data.calleeId === "string" ? data.calleeId.trim() : "";
  const conversationId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
  const status = typeof data.status === "string" ? data.status.trim() : "";
  const callType = data.callType === "video" ? "video" : "audio";
  const participantIds = Array.isArray(data.participantIds)
    ? data.participantIds.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];

  let createdAtMs = 0;
  if (typeof data.createdAt === "string") {
    const parsed = Date.parse(data.createdAt);
    if (Number.isFinite(parsed)) createdAtMs = parsed;
  } else if (typeof doc.createTime === "string") {
    const parsed = Date.parse(doc.createTime);
    if (Number.isFinite(parsed)) createdAtMs = parsed;
  }
  // Do not turn a malformed record without a server timestamp into a fresh call.
  if (createdAtMs <= 0) return null;

  return {
    callId,
    conversationId,
    callerId,
    calleeId,
    participantIds,
    callType,
    status,
    createdAtMs,
  };
}

export async function listUserNotificationTokens(
  projectId: string,
  accessToken: string,
  uid: string,
  limit = 20,
  fetchImpl: typeof fetch = fetch,
): Promise<FirestoreNotificationTokenRecord[]> {
  if (!uid || uid.includes("/")) return [];
  const url = `${encodeDocumentPath(projectId, `users/${uid}`)}/notificationTokens?pageSize=${Math.max(1, Math.min(20, limit))}`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });
  if (response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(`firestore_list_tokens_http_${response.status}`);
  }
  const body = (await response.json()) as { documents?: RawFirestoreDocument[] };
  if (!Array.isArray(body.documents)) {
    return [];
  }

  const results: FirestoreNotificationTokenRecord[] = [];
  for (const docItem of body.documents) {
    const data = decodeFields(docItem.fields);
    const token = typeof data.token === "string" ? data.token.trim() : "";
    const platform = data.platform === "android" ? "android" : "web";
    const docName = typeof docItem.name === "string" ? docItem.name : "";
    if (!token || !docName) continue;
    const segments = docName.split("/");
    const docId = segments[segments.length - 1] ?? "";
    results.push({ docName, docId, token, platform });
  }
  return results;
}

export async function getCallerProfileSummary(
  projectId: string,
  accessToken: string,
  callerId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FirestoreCallerProfile> {
  const doc = await getFirestoreDocument(projectId, accessToken, `profiles/${callerId}`, fetchImpl);
  const data = doc.data;
  const displayName = typeof data.displayName === "string" ? data.displayName.trim() : "";
  const username = typeof data.username === "string" ? data.username.trim() : "";
  const callerName = displayName || (username ? `@${username}` : "Cadux member");
  const callerAvatarEmoji = typeof data.profileAvatar === "string" && data.profileAvatar.trim()
    ? data.profileAvatar.trim()
    : "🙂";
  const rawAvatarUrl = typeof data.googlePhotoUrl === "string" ? data.googlePhotoUrl.trim() : "";
  const callerAvatarUrl = /^https:\/\/[A-Za-z0-9-]+\.googleusercontent\.com\/[^\s"<>]+$/i.test(rawAvatarUrl)
    ? rawAvatarUrl
    : "";
  return {
    callerName,
    callerAvatarEmoji,
    callerAvatarUrl,
  };
}

export async function acquireFirestoreIdempotencyLock(
  projectId: string,
  accessToken: string,
  lockId: string,
  metadata: { kind: string; callId: string; status?: string },
  nowMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ acquired: boolean }> {
  const commitUrl = `${FIRESTORE_API_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`;
  const docName = documentResourceName(projectId, `push_dispatch_locks/${lockId}`);
  const fields: Record<string, FirestoreValue> = {
    kind: { stringValue: metadata.kind },
    callId: { stringValue: metadata.callId },
    createdAt: { timestampValue: new Date(nowMs).toISOString() },
  };
  if (metadata.status) {
    fields.status = { stringValue: metadata.status };
  }

  const response = await fetchImpl(commitUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docName,
            fields,
          },
          currentDocument: {
            exists: false,
          },
        },
      ],
    }),
  });

  if (response.ok) {
    return { acquired: true };
  }
  if (response.status === 409 || response.status === 412) {
    return { acquired: false };
  }
  const text = await response.text().catch(() => "");
  if (response.status === 400 && /ALREADY_EXISTS|FAILED_PRECONDITION|exists/i.test(text)) {
    return { acquired: false };
  }
  throw new Error(`firestore_lock_commit_http_${response.status}`);
}

export async function releaseFirestoreIdempotencyLock(
  projectId: string,
  accessToken: string,
  lockId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const docName = documentResourceName(projectId, `push_dispatch_locks/${lockId}`);
  await deleteFirestoreDocumentsBatch(projectId, accessToken, [docName], fetchImpl);
}

export async function deleteFirestoreDocumentsBatch(
  projectId: string,
  accessToken: string,
  docFullNames: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  if (docFullNames.length === 0) return 0;
  const uniqueNames = Array.from(new Set(docFullNames.filter(Boolean)));
  const commitUrl = `${FIRESTORE_API_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents:commit`;
  const response = await fetchImpl(commitUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      writes: uniqueNames.map((name) => ({ delete: name })),
    }),
  });
  if (!response.ok) {
    throw new Error(`firestore_delete_commit_http_${response.status}`);
  }
  return uniqueNames.length;
}
