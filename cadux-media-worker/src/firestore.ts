const FIRESTORE_API_BASE = "https://firestore.googleapis.com/v1";
const FCM_API_BASE = "https://fcm.googleapis.com/v1";

// Must remain synchronized with src/domain/policies.ts and firestore.rules.
export const TERMS_POLICY_VERSION = "terms-draft-1";
export const TERMS_POLICY_HASH = "7be090b99578b97bcbe2acecea7d318be81def50677e111eaedb47bdd88d9aaa";

export interface FirestoreValue {
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  nullValue?: null;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
}

export interface RawFirestoreDocument {
  name?: string;
  createTime?: string;
  updateTime?: string;
  fields?: Record<string, FirestoreValue>;
}

export interface FirestoreDocResult {
  exists: boolean;
  name: string;
  updateTime?: string;
  data: Record<string, unknown>;
}

export interface RegisteredDeviceRecord {
  deviceId: string;
  targetHandle: string;
  uid: string;
  platform: "android" | "web";
  status: string;
  lastActiveAtMs: number;
  keyVersion: number;
  publicKeySpkiB64: string;
  identityKeySpkiB64: string;
  identityKeyFingerprint: string | null;
  peerCertificate: Record<string, unknown> | null;
  keySignatureB64: string;
  fcmTokenHash: string | null;
}

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

export function makeQueueDocId(conversationId: string, mediaId: string): string {
  return `${conversationId}:${mediaId}`;
}

export interface UserRecoveryKeyRecord {
  uid: string;
  keyVersion: number;
  recoveryPublicKeySpkiB64: string;
  identityKeySpkiB64: string;
  identityKeyFingerprint: string | null;
  peerCertificate: Record<string, unknown> | null;
  keySignatureB64: string;
}

export function encodeValue(value: unknown): FirestoreValue {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non_finite_number");
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeValue) } };
  }
  if (value instanceof Map) {
    const fields: Record<string, FirestoreValue> = Object.create(null) as Record<string, FirestoreValue>;
    for (const [k, v] of value.entries()) {
      const ks = String(k);
      if (isUnsafeObjectKey(ks)) throw new Error("unsafe_map_key");
      if (v !== undefined) {
        Object.defineProperty(fields, ks, { value: encodeValue(v), enumerable: true, configurable: true, writable: true });
      }
    }
    return { mapValue: { fields } };
  }
  if (typeof value === "object") {
    const fields: Record<string, FirestoreValue> = Object.create(null) as Record<string, FirestoreValue>;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isUnsafeObjectKey(k)) throw new Error("unsafe_object_key");
      if (v !== undefined) {
        Object.defineProperty(fields, k, { value: encodeValue(v), enumerable: true, configurable: true, writable: true });
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

export function encodeFields(data: Record<string, unknown>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = Object.create(null) as Record<string, FirestoreValue>;
  for (const [k, v] of Object.entries(data)) {
    if (isUnsafeObjectKey(k)) throw new Error("unsafe_field_key");
    if (v !== undefined) {
      Object.defineProperty(fields, k, { value: encodeValue(v), enumerable: true, configurable: true, writable: true });
    }
  }
  return fields;
}

export function decodeValue(value: FirestoreValue | undefined): unknown {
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
  if (!fields) return {};
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (isUnsafeObjectKey(k)) continue;
    Object.defineProperty(result, k, { value: decodeValue(v), enumerable: true, configurable: true, writable: true });
  }
  return result;
}

export function docResourceName(projectId: string, docPath: string): string {
  const clean = docPath.split("/").filter(Boolean).join("/");
  return `projects/${projectId}/databases/(default)/documents/${clean}`;
}

function docUrl(projectId: string, docPath: string): string {
  const clean = docPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return `${FIRESTORE_API_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${clean}`;
}

function docsBaseUrl(projectId: string): string {
  return `${FIRESTORE_API_BASE}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
}

export async function getFirestoreDocument(
  projectId: string,
  accessToken: string,
  docPath: string,
  fetchImpl: typeof fetch = fetch,
  transactionId?: string,
): Promise<FirestoreDocResult> {
  const base = docUrl(projectId, docPath);
  const url = transactionId ? `${base}?transaction=${encodeURIComponent(transactionId)}` : base;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  if (response.status === 404) {
    return { exists: false, name: docResourceName(projectId, docPath), data: {} };
  }
  if (!response.ok) {
    throw new Error(`firestore_get_http_${response.status}`);
  }
  const raw = (await response.json()) as RawFirestoreDocument;
  return {
    exists: true,
    name: raw.name ?? docResourceName(projectId, docPath),
    updateTime: raw.updateTime,
    data: decodeFields(raw.fields),
  };
}

export interface ListedFirestoreDoc {
  id: string;
  name: string;
  updateTime?: string;
  data: Record<string, unknown>;
}

export async function listSubcollectionDocsPage(
  projectId: string,
  accessToken: string,
  parentPath: string,
  collectionId: string,
  pageSize = 50,
  pageToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ docs: ListedFirestoreDoc[]; nextPageToken?: string }> {
  const parentPrefix = parentPath ? docUrl(projectId, parentPath) : docsBaseUrl(projectId);
  const base = `${parentPrefix}/${encodeURIComponent(collectionId)}?pageSize=${pageSize}`;
  const url = pageToken ? `${base}&pageToken=${encodeURIComponent(pageToken)}` : base;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  });
  if (response.status === 404) return { docs: [] };
  if (!response.ok) throw new Error(`firestore_list_http_${response.status}`);
  const body = (await response.json()) as { documents?: RawFirestoreDocument[]; nextPageToken?: string };
  const docs: ListedFirestoreDoc[] = [];
  if (Array.isArray(body.documents)) {
    for (const d of body.documents) {
      const name = d.name ?? "";
      docs.push({ id: name.split("/").pop() ?? "", name, updateTime: d.updateTime, data: decodeFields(d.fields) });
    }
  }
  return { docs, nextPageToken: body.nextPageToken || undefined };
}

export async function listSubcollectionDocs(
  projectId: string,
  accessToken: string,
  parentPath: string,
  collectionId: string,
  pageSize = 50,
  fetchImpl: typeof fetch = fetch,
  maxPages = 20,
): Promise<ListedFirestoreDoc[]> {
  const allDocs: ListedFirestoreDoc[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const pageResult = await listSubcollectionDocsPage(
      projectId,
      accessToken,
      parentPath,
      collectionId,
      pageSize,
      pageToken,
      fetchImpl,
    );
    allDocs.push(...pageResult.docs);
    if (!pageResult.nextPageToken) break;
    pageToken = pageResult.nextPageToken;
  }
  return allDocs;
}

export async function runStructuredQuery(
  projectId: string,
  accessToken: string,
  structuredQuery: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  parentDocPath?: string,
  transactionId?: string,
): Promise<Array<{ id: string; name: string; updateTime?: string; data: Record<string, unknown> }>> {
  const endpoint = parentDocPath
    ? `${docUrl(projectId, parentDocPath)}:runQuery`
    : `${docsBaseUrl(projectId)}:runQuery`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      structuredQuery,
      ...(transactionId ? { transaction: transactionId } : {}),
    }),
  });
  if (!response.ok) throw new Error(`firestore_query_http_${response.status}`);
  const rows = (await response.json()) as Array<{ document?: RawFirestoreDocument }>;
  const out: Array<{ id: string; name: string; updateTime?: string; data: Record<string, unknown> }> = [];
  for (const row of rows) {
    const doc = row.document;
    if (!doc?.name) continue;
    out.push({
      id: doc.name.split("/").pop() ?? "",
      name: doc.name,
      updateTime: doc.updateTime,
      data: decodeFields(doc.fields),
    });
  }
  return out;
}

export async function commitWrites(
  projectId: string,
  accessToken: string,
  writes: Array<Record<string, unknown>>,
  transactionId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; conflict: boolean }> {
  const response = await fetchImpl(`${docsBaseUrl(projectId)}:commit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      writes,
      ...(transactionId ? { transaction: transactionId } : {}),
    }),
  });
  if (response.status === 409 || response.status === 412) {
    return { ok: false, status: response.status, conflict: true };
  }
  if (response.status === 400) {
    const text = await response.text().catch(() => "");
    if (/ALREADY_EXISTS|FAILED_PRECONDITION|ABORTED|EXPIRED|does not match|exists/i.test(text)) {
      return { ok: false, status: 400, conflict: true };
    }
    throw new Error(`firestore_commit_http_400:${text.slice(0, 120)}`);
  }
  if (!response.ok) {
    throw new Error(`firestore_commit_http_${response.status}`);
  }
  return { ok: true, status: response.status, conflict: false };
}

export async function beginFirestoreTransaction(
  projectId: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchImpl(`${docsBaseUrl(projectId)}:beginTransaction`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ options: { readWrite: {} } }),
  });
  if (!response.ok) throw new Error(`firestore_begin_tx_http_${response.status}`);
  const payload = (await response.json()) as { transaction?: string };
  if (!payload.transaction) throw new Error("firestore_missing_tx_id");
  return payload.transaction;
}

export async function rollbackFirestoreTransaction(
  projectId: string,
  accessToken: string,
  transactionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await fetchImpl(`${docsBaseUrl(projectId)}:rollback`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ transaction: transactionId }),
  }).catch(() => undefined);
}

export function isAdultBirthDateIso(dateOfBirthIso: unknown, nowMs: number): boolean {
  if (typeof dateOfBirthIso !== "string") return false;
  const dobMs = Date.parse(dateOfBirthIso);
  if (!Number.isFinite(dobMs)) return false;
  const dob = new Date(dobMs);
  const now = new Date(nowMs);
  const cutoffYear = now.getUTCFullYear() - 18;
  const dobYear = dob.getUTCFullYear();
  if (dobYear < cutoffYear) return true;
  if (dobYear > cutoffYear) return false;
  const dobMonth = dob.getUTCMonth();
  const nowMonth = now.getUTCMonth();
  if (dobMonth < nowMonth) return true;
  if (dobMonth > nowMonth) return false;
  return dob.getUTCDate() <= now.getUTCDate();
}

export async function verifyUserEligible(
  projectId: string,
  accessToken: string,
  uid: string,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now(),
  transactionId?: string,
): Promise<boolean> {
  const [privateDoc, termsDoc, profileDoc, deletionDoc] = await Promise.all([
    getFirestoreDocument(projectId, accessToken, `user_private/${uid}`, fetchImpl, transactionId),
    getFirestoreDocument(projectId, accessToken, `user_policy_acceptances/${uid}_terms_${TERMS_POLICY_VERSION}`, fetchImpl, transactionId),
    getFirestoreDocument(projectId, accessToken, `profiles/${uid}`, fetchImpl, transactionId),
    getFirestoreDocument(projectId, accessToken, `account_deletion_jobs/${uid}`, fetchImpl, transactionId),
  ]);

  if (deletionDoc.exists) return false;
  if (!privateDoc.exists || privateDoc.data.disabled === true || privateDoc.data.adultSelfDeclaration !== true) return false;
  if (!isAdultBirthDateIso(privateDoc.data.dateOfBirth, nowMs)) return false;
  if (
    !termsDoc.exists
    || termsDoc.data.accepted !== true
    || termsDoc.data.policyVersion !== TERMS_POLICY_VERSION
    || termsDoc.data.policyHash !== TERMS_POLICY_HASH
  ) {
    return false;
  }
  if (!profileDoc.exists || profileDoc.data.disabled === true) return false;
  const accountStatus = profileDoc.data.accountStatus;
  if (typeof accountStatus === "string" && accountStatus !== "active") return false;
  return true;
}

export async function getConversationMembers(
  projectId: string,
  accessToken: string,
  conversationId: string,
  fetchImpl: typeof fetch = fetch,
  transactionId?: string,
): Promise<{ exists: boolean; memberIds: string[]; kind: string; title: string; disappearingAfterSeconds: number }> {
  const convDoc = await getFirestoreDocument(projectId, accessToken, `conversations/${conversationId}`, fetchImpl, transactionId);
  if (!convDoc.exists) {
    return { exists: false, memberIds: [], kind: "direct", title: "", disappearingAfterSeconds: 0 };
  }
  const memberIds = Array.isArray(convDoc.data.memberIds)
    ? convDoc.data.memberIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  return {
    exists: true,
    memberIds,
    kind: typeof convDoc.data.kind === "string" ? convDoc.data.kind : "direct",
    title: typeof convDoc.data.title === "string" ? convDoc.data.title : "",
    disappearingAfterSeconds: Number(convDoc.data.disappearingAfterSeconds ?? 0),
  };
}

export async function listConversationTargetKeys(
  projectId: string,
  accessToken: string,
  memberIds: string[],
  staleCutoffMs: number,
  fetchImpl: typeof fetch = fetch,
  transactionId?: string,
): Promise<{
  devices: RegisteredDeviceRecord[];
  recoveryKeysByUid: Record<string, UserRecoveryKeyRecord>;
  deletedUids: Set<string>;
}> {
  const devices: RegisteredDeviceRecord[] = [];
  const recoveryKeysByUid: Record<string, UserRecoveryKeyRecord> = {};
  const deletedUids = new Set<string>();

  await Promise.all(
    memberIds.map(async (uid) => {
      const [deletionDoc, deviceDocs, recoveryDoc] = await Promise.all([
        getFirestoreDocument(projectId, accessToken, `account_deletion_jobs/${uid}`, fetchImpl, transactionId),
        transactionId
          ? runStructuredQuery(
              projectId,
              accessToken,
              { from: [{ collectionId: "devices" }], limit: 100 },
              fetchImpl,
              `users/${uid}`,
              transactionId,
            )
          : listSubcollectionDocs(projectId, accessToken, `users/${uid}`, "devices", 20, fetchImpl),
        getFirestoreDocument(projectId, accessToken, `users/${uid}/mediaRecovery/current`, fetchImpl, transactionId),
      ]);
      if (deletionDoc.exists) {
        deletedUids.add(uid);
        return;
      }
      if (recoveryDoc.exists && typeof recoveryDoc.data.recoveryPublicKeySpkiB64 === "string" && recoveryDoc.data.recoveryPublicKeySpkiB64) {
        recoveryKeysByUid[uid] = {
          uid,
          keyVersion: Number(recoveryDoc.data.keyVersion ?? 1),
          recoveryPublicKeySpkiB64: recoveryDoc.data.recoveryPublicKeySpkiB64,
          identityKeySpkiB64: typeof recoveryDoc.data.identityKeySpkiB64 === "string" ? recoveryDoc.data.identityKeySpkiB64 : "",
          identityKeyFingerprint: typeof recoveryDoc.data.identityKeyFingerprint === "string"
            ? recoveryDoc.data.identityKeyFingerprint
            : null,
          peerCertificate: recoveryDoc.data.peerCertificate && typeof recoveryDoc.data.peerCertificate === "object"
            ? (recoveryDoc.data.peerCertificate as Record<string, unknown>)
            : null,
          keySignatureB64: typeof recoveryDoc.data.keySignatureB64 === "string" ? recoveryDoc.data.keySignatureB64 : "",
        };
      }
      for (const item of deviceDocs) {
        if (/^__.*__$/.test(item.id)) continue;
        if (item.data.status !== "active") continue;
        const lastActiveIso = typeof item.data.lastActiveAt === "string" ? item.data.lastActiveAt : "";
        const lastActiveMs = lastActiveIso ? Date.parse(lastActiveIso) : 0;
        if (!Number.isFinite(lastActiveMs) || lastActiveMs < staleCutoffMs) continue;
        const publicKeySpkiB64 = typeof item.data.publicKeySpkiB64 === "string" ? item.data.publicKeySpkiB64 : "";
        if (!publicKeySpkiB64) continue;
        const targetHandle = typeof item.data.targetHandle === "string" && item.data.targetHandle
          ? item.data.targetHandle
          : item.id;
        devices.push({
          deviceId: item.id,
          targetHandle,
          uid,
          platform: item.data.platform === "android" ? "android" : "web",
          status: "active",
          lastActiveAtMs: lastActiveMs,
          keyVersion: Number(item.data.keyVersion ?? 1),
          publicKeySpkiB64,
          identityKeySpkiB64: typeof item.data.identityKeySpkiB64 === "string" ? item.data.identityKeySpkiB64 : "",
          identityKeyFingerprint: typeof item.data.identityKeyFingerprint === "string" ? item.data.identityKeyFingerprint : null,
          peerCertificate: item.data.peerCertificate && typeof item.data.peerCertificate === "object"
            ? (item.data.peerCertificate as Record<string, unknown>)
            : null,
          keySignatureB64: typeof item.data.keySignatureB64 === "string" ? item.data.keySignatureB64 : "",
          fcmTokenHash: typeof item.data.fcmTokenHash === "string" ? item.data.fcmTokenHash : null,
        });
      }
    }),
  );

  return { devices, recoveryKeysByUid, deletedUids };
}

function isInvalidFcmTokenError(status: number, responseBody: string): boolean {
  if (status !== 400 && status !== 404) return false;
  if (/UNREGISTERED|registration-token-not-registered|invalid-registration-token/i.test(responseBody)) {
    return true;
  }
  try {
    const parsed = JSON.parse(responseBody) as {
      error?: {
        status?: string;
        message?: string;
        details?: Array<{
          errorCode?: string;
          fieldViolations?: Array<{ field?: string }>;
        }>;
      };
    };
    const err = parsed?.error;
    if (!err) return false;
    if (err.status === "NOT_FOUND") return true;
    const details = Array.isArray(err.details) ? err.details : [];
    for (const detail of details) {
      if (detail.errorCode === "UNREGISTERED" || detail.errorCode === "SENDER_ID_MISMATCH") {
        return true;
      }
      if (
        Array.isArray(detail.fieldViolations)
        && detail.fieldViolations.some((v) => v.field === "message.token")
      ) {
        return true;
      }
    }
    if (
      status === 400
      && err.status === "INVALID_ARGUMENT"
      && typeof err.message === "string"
      && /registration token|not a valid FCM/i.test(err.message)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function dispatchMediaAvailableFcm(params: {
  projectId: string;
  accessToken: string;
  recipientUids: string[];
  currentMemberIds?: string[];
  conversationId: string;
  mediaId: string;
  senderId: string;
  originFcmTokenHash?: string | null;
  mediaCategory: string;
  isGroup: boolean;
  conversationTitle: string;
  fetchImpl?: typeof fetch;
}): Promise<{ targeted: number; sent: number; cleaned: number; suppressed: number }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const activeMemberSet = params.currentMemberIds ? new Set(params.currentMemberIds) : null;
  const uniqueUids = Array.from(new Set(params.recipientUids.filter(Boolean)))
    .filter((uid) => !activeMemberSet || activeMemberSet.has(uid));
  if (uniqueUids.length === 0) return { targeted: 0, sent: 0, cleaned: 0, suppressed: 0 };

  const perUserContext = await Promise.all(
    uniqueUids.map(async (uid) => {
      const [settingsResult, memberStateResult, deletionResult, tokensResult] = await Promise.all([
        getFirestoreDocument(params.projectId, params.accessToken, `user_settings/${uid}`, fetchImpl)
          .then((doc) => ({ ok: true as const, doc }))
          .catch(() => ({ ok: false as const, doc: null })),
        getFirestoreDocument(
          params.projectId,
          params.accessToken,
          `conversations/${params.conversationId}/memberState/${uid}`,
          fetchImpl,
        )
          .then((doc) => ({ ok: true as const, doc }))
          .catch(() => ({ ok: false as const, doc: null })),
        getFirestoreDocument(params.projectId, params.accessToken, `account_deletion_jobs/${uid}`, fetchImpl)
          .then((doc) => ({ ok: true as const, exists: doc.exists }))
          .catch(() => ({ ok: false as const, exists: true })),
        listSubcollectionDocs(params.projectId, params.accessToken, `users/${uid}`, "notificationTokens", 20, fetchImpl)
          .then((tokens) => ({ ok: true as const, tokens }))
          .catch(() => ({ ok: false as const, tokens: [] })),
      ]);

      return {
        uid,
        privacyChecksOk: settingsResult.ok && memberStateResult.ok && deletionResult.ok && !deletionResult.exists,
        settings: settingsResult.doc?.data ?? {},
        memberState: memberStateResult.doc?.data ?? {},
        tokens: tokensResult.tokens,
      };
    }),
  );

  const outbound: Array<{ tokenDocName: string; payload: Record<string, unknown> }> = [];
  let suppressed = 0;

  for (const userCtx of perUserContext) {
    // Fail closed if privacy / settings / memberState / deletion lookups could not complete.
    if (!userCtx.privacyChecksOk) {
      suppressed += 1;
      continue;
    }
    if (
      userCtx.settings.notificationsEnabled === false
      || userCtx.memberState.muted === true
      || userCtx.memberState.locked === true
      || userCtx.memberState.deletedAt != null
    ) {
      suppressed += 1;
      continue;
    }

    const showPreview = userCtx.settings.showMessagePreview !== false;
    const categoryLabel = showPreview ? params.mediaCategory : "attachment";
    const safeTitle = showPreview ? params.conversationTitle : "Cadux";

    for (const tokenDoc of userCtx.tokens) {
      // Exclude the sender's originating device FCM token so sender does not
      // receive a push notification for their own upload.
      if (userCtx.uid === params.senderId && params.originFcmTokenHash && tokenDoc.id === params.originFcmTokenHash) {
        continue;
      }
      const token = typeof tokenDoc.data.token === "string" ? tokenDoc.data.token.trim() : "";
      if (!token) continue;
      const platform = tokenDoc.data.platform === "android" ? "android" : "web";
      const messagePayload: Record<string, unknown> = {
        token,
        data: showPreview
          ? {
              type: "media_available",
              conversationId: params.conversationId,
              mediaId: params.mediaId,
              senderId: params.senderId,
              recipientUid: userCtx.uid,
              mediaCategory: categoryLabel,
              isGroup: params.isGroup ? "true" : "false",
              conversationTitle: safeTitle,
              showPreview: "true",
            }
          : {
              type: "media_available",
              recipientUid: userCtx.uid,
              mediaCategory: "attachment",
              conversationTitle: "Cadux",
              showPreview: "false",
            },
      };
      if (platform === "android") {
        messagePayload.android = { priority: "HIGH", ttl: "86400s" };
      } else {
        messagePayload.webpush = {
          headers: { TTL: "86400" },
          fcm_options: {
            link: showPreview ? `/app/chat/${encodeURIComponent(params.conversationId)}` : "/app",
          },
        };
      }
      outbound.push({ tokenDocName: tokenDoc.name, payload: messagePayload });
    }
  }

  let sent = 0;
  const staleTokenDeletes: string[] = [];

  await Promise.all(
    outbound.map(async (item) => {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const res = await fetchImpl(`${FCM_API_BASE}/projects/${encodeURIComponent(params.projectId)}/messages:send`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ message: item.payload }),
        }).catch(() => null);

        if (res && res.ok) {
          sent += 1;
          return;
        }
        if (res && (res.status === 429 || res.status >= 500) && attempt === 1) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        if (res) {
          const text = await res.text().catch(() => "");
          if (isInvalidFcmTokenError(res.status, text)) {
            staleTokenDeletes.push(item.tokenDocName);
          }
        }
        return;
      }
    }),
  );

  let cleaned = 0;
  if (staleTokenDeletes.length > 0) {
    const uniqueDeletes = Array.from(new Set(staleTokenDeletes));
    const res = await commitWrites(
      params.projectId,
      params.accessToken,
      uniqueDeletes.map((name) => ({ delete: name })),
      undefined,
      fetchImpl,
    ).catch(() => ({ ok: false }));
    if (res.ok) cleaned = uniqueDeletes.length;
  }

  return { targeted: outbound.length, sent, cleaned, suppressed };
}
