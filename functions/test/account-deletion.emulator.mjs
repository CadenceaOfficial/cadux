import assert from "node:assert/strict";
import { initializeApp, deleteApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

const projectId = "demo-cadux-22a5d";
const app = initializeApp({ projectId }, "account-deletion-emulator-test");
const auth = getAuth(app);
const db = getFirestore(app);
const uid = "deletion-test-account-a";
const peerUid = "deletion-test-account-b";

async function deleteIfPresent(id) {
  try { await auth.deleteUser(id); } catch (error) { if (error.code !== "auth/user-not-found") throw error; }
}

async function createTestAccount(id, username) {
  const credentials = { email: `${id}@example.test`, password: "Cadux-Test-A-2050!" };
  await auth.createUser({ uid: id, ...credentials, emailVerified: true });
  const batch = db.batch();
  batch.set(db.doc(`profiles/${id}`), {
    displayName: `Synthetic ${id}`,
    username,
    profileAvatar: "🙂",
    accountStatus: "active",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(`usernames/${username}`), { uid: id, createdAt: FieldValue.serverTimestamp() });
  batch.set(db.doc(`user_private/${id}`), {
    userId: id,
    dateOfBirth: new Date("1990-01-01T00:00:00.000Z"),
    adultSelfDeclaration: true,
    createdAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(`user_settings/${id}`), { theme: "dark", createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
  batch.set(db.doc(`user_policy_acceptances/${id}_terms_terms-draft-1`), { userId: id, policyType: "terms", policyVersion: "terms-draft-1", policyHash: "test", accepted: true, acceptedAt: FieldValue.serverTimestamp() });
  await batch.commit();
  return credentials;
}

async function signInTestAccount({ email, password }) {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099";
  const response = await fetch(`http://${host}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const body = await response.json();
  assert.equal(response.ok, true, `Auth emulator token exchange failed: ${JSON.stringify(body)}`);
  return body.idToken;
}

try {
  await Promise.all([deleteIfPresent(uid), deleteIfPresent(peerUid)]);
  const accountA = await createTestAccount(uid, "delete_a_2050");
  await createTestAccount(peerUid, "preserve_b_2050");

  const conversationIds = ["deletion-test-direct", "deletion-test-group"];
  for (const [index, conversationId] of conversationIds.entries()) {
    await db.doc(`conversations/${conversationId}`).set({
      kind: index === 0 ? "direct" : "group",
      title: index === 0 ? "" : "Deletion test group",
      memberIds: [uid, peerUid],
      createdBy: uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      lastMessageText: "hello from A",
      lastMessageId: `old-message-${index}`,
      lastMessageSenderId: uid,
      lastMessageAt: FieldValue.serverTimestamp(),
      disappearingAfterSeconds: 0,
    });
    await db.doc(`conversations/${conversationId}/messages/old-message-${index}`).set({
      senderId: uid,
      text: `Historical message ${index}`,
      createdAt: FieldValue.serverTimestamp(),
      neverExpires: true,
      expiresAt: null,
    });
  }

  await db.doc(`notes/${uid}`).set({
    id: uid,
    userId: uid,
    text: "Temporary deletion test note",
    color: "terracotta",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  await db.doc(`notes/${uid}/connections/${peerUid}`).set({
    authorId: uid,
    viewerId: peerUid,
    conversationId: "deletion-test-group",
    updatedAt: FieldValue.serverTimestamp(),
  });

  await db.doc(`profiles/${uid}`).update({ accountStatus: "pendingDeletion" });
  await db.doc(`account_deletion_jobs/${uid}`).set({
    uid,
    status: "pendingRetry",
    requestedAt: FieldValue.serverTimestamp(),
    processedConversationCount: 0,
  });
  const idToken = await signInTestAccount(accountA);
  const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST ?? "127.0.0.1:5001";
  const statusResponse = await fetch(`http://${functionsHost}/${projectId}/us-central1/getCaduxAccountDeletionStatus`, {
    method: "POST",
    headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
    body: JSON.stringify({ data: {} }),
  });
  const statusBody = await statusResponse.json();
  assert.equal(statusResponse.ok, true, `Deletion status callable failed: ${JSON.stringify(statusBody)}`);
  assert.equal(statusBody.result?.pending, true);
  assert.equal(statusBody.result?.status, "pendingRetry");

  const response = await fetch(`http://${functionsHost}/${projectId}/${"us-central1"}/deleteCaduxAccount`, {
    method: "POST",
    headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
    body: JSON.stringify({ data: { confirm: true } }),
  });
  const body = await response.json();
  assert.equal(response.ok, true, `Deletion callable failed: ${JSON.stringify(body)}`);
  assert.equal(body.result?.deleted, true, `Deletion was not confirmed: ${JSON.stringify(body)}`);

  await assert.rejects(() => auth.getUser(uid), (error) => error.code === "auth/user-not-found");
  const [profile, privateData, settings, terms, reservation, noteDoc, noteConnection, job] = await Promise.all([
    db.doc(`profiles/${uid}`).get(),
    db.doc(`user_private/${uid}`).get(),
    db.doc(`user_settings/${uid}`).get(),
    db.doc(`user_policy_acceptances/${uid}_terms_terms-draft-1`).get(),
    db.doc("usernames/delete_a_2050").get(),
    db.doc(`notes/${uid}`).get(),
    db.doc(`notes/${uid}/connections/${peerUid}`).get(),
    db.doc(`account_deletion_jobs/${uid}`).get(),
  ]);
  assert.equal(profile.exists, false);
  assert.equal(privateData.exists, false);
  assert.equal(settings.exists, false);
  assert.equal(terms.exists, false);
  assert.equal(reservation.exists, false);
  assert.equal(noteDoc.exists, false);
  assert.equal(noteConnection.exists, false);
  assert.equal(job.get("status"), "completed");

  for (const conversationId of conversationIds) {
    const [conversation, oldMessage, messages] = await Promise.all([
      db.doc(`conversations/${conversationId}`).get(),
      db.doc(`conversations/${conversationId}/messages/old-message-${conversationIds.indexOf(conversationId)}`).get(),
      db.collection(`conversations/${conversationId}/messages`).get(),
    ]);
    assert.deepEqual(conversation.get("memberIds"), [peerUid]);
    assert.equal(conversation.get("createdBy"), peerUid);
    assert.equal(conversation.get("deletedParticipantCount"), 1);
    assert.equal(oldMessage.get("text"), `Historical message ${conversationIds.indexOf(conversationId)}`);
    assert.equal(oldMessage.get("senderId"), "deleted-account");
    assert.equal(messages.docs.filter((message) => message.get("kind") === "system" && message.get("text") === "This account has been deleted.").length, 1);
  }

  console.log("Account deletion emulator integration passed for accounts A and B.");
  await deleteIfPresent(peerUid);
} finally {
  await deleteApp(app);
}
