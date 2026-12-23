import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { beforeAll, beforeEach, afterAll, describe, expect, it } from "vitest";
import {
  Timestamp,
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";

const projectId = "demo-cadux-22a5d";
const authTime = 1_700_000_000;
const policyVersion = "terms-draft-1";
const policyHash = "7be090b99578b97bcbe2acecea7d318be81def50677e111eaedb47bdd88d9aaa";
let environment: RulesTestEnvironment;

beforeAll(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: await readFile("firestore.rules", "utf8") },
  });
});

beforeEach(async () => environment.clearFirestore());
afterAll(async () => environment.cleanup());

async function seedEligibleUser(uid: string): Promise<void> {
  const username = uid.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 18) || "member";
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "user_private", uid), {
      userId: uid,
      dateOfBirth: Timestamp.fromDate(new Date(Date.UTC(1990, 0, 1))),
      adultSelfDeclaration: true,
      createdAt: Timestamp.now(),
    });
    await setDoc(doc(db, "user_policy_acceptances", `${uid}_terms_${policyVersion}`), {
      userId: uid,
      policyType: "terms",
      policyVersion,
      policyHash,
      accepted: true,
      acceptedAt: Timestamp.now(),
      consentMethod: "explicit_checkbox",
      source: "web_onboarding",
      sessionReference: authTime,
      acceptanceId: `${uid}_terms_${policyVersion}`,
    });
    await setDoc(doc(db, "profiles", uid), {
      displayName: uid,
      username,
      profileAvatar: "🙂",
      accountStatus: "active",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
    await setDoc(doc(db, "usernames", username), { uid, createdAt: Timestamp.now() });
  });
}

function eligibleDb(uid: string) {
  return environment.authenticatedContext(uid, { auth_time: authTime }).firestore();
}

async function createActiveTestNote(uid: string, text: string, color: string) {
  const db = eligibleDb(uid);
  const noteRef = doc(db, "notes", uid);
  await setDoc(noteRef, {
    id: uid,
    userId: uid,
    text,
    color,
    createdAt: serverTimestamp(),
    expiresAt: null,
    status: "initializing",
    updatedAt: serverTimestamp(),
  });
  const snapshot = await getDoc(noteRef);
  const createdAt = snapshot.data()?.createdAt as Timestamp;
  await updateDoc(noteRef, {
    expiresAt: Timestamp.fromMillis(createdAt.toMillis() + 16 * 60 * 60 * 1000),
    status: "active",
    updatedAt: serverTimestamp(),
  });
  return noteRef;
}

async function submitOnboarding(uid: string, birthDate: string, username = uid): Promise<void> {
  const db = eligibleDb(uid);
  const acceptanceId = `${uid}_terms_${policyVersion}`;
  const normalizedUsername = username.toLowerCase().replace(/[^a-z0-9_@]/g, "");
  const batch = writeBatch(db);
  batch.set(doc(db, "user_private", uid), {
    userId: uid,
    dateOfBirth: Timestamp.fromDate(new Date(`${birthDate}T00:00:00.000Z`)),
    adultSelfDeclaration: true,
    createdAt: serverTimestamp(),
  });
  batch.set(doc(db, "user_policy_acceptances", acceptanceId), {
    userId: uid,
    policyType: "terms",
    policyVersion,
    policyHash,
    accepted: true,
    acceptedAt: serverTimestamp(),
    consentMethod: "explicit_checkbox",
    source: "web_onboarding",
    sessionReference: authTime,
    acceptanceId,
  });
  batch.set(doc(db, "profiles", uid), {
    displayName: uid,
    username: normalizedUsername,
    profileAvatar: "🙂",
    accountStatus: "active",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, "usernames", normalizedUsername), { uid, createdAt: serverTimestamp() });
  batch.set(doc(db, "user_settings", uid), {
    theme: "dark",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await batch.commit();
}

function directConversationId(userA: string, userB: string): string {
  const pair = [userA, userB].sort().join(":");
  return `dm_${createHash("sha256").update(pair).digest("hex")}`;
}

function directConversation(memberIds: string[], createdBy: string) {
  return {
    kind: "direct",
    title: "",
    memberIds,
    createdBy,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    lastMessageText: "",
    lastMessageId: null,
    lastMessageSenderId: "",
    lastMessageAt: null,
    disappearingAfterSeconds: 0,
  };
}

describe("Firestore authorization rules", () => {
  it("allows an authenticated user to check their current Terms record before onboarding", async () => {
    const db = eligibleDb("new-user");
    await assertSucceeds(getDoc(doc(db, "user_private", "new-user")));
    await assertSucceeds(getDoc(doc(db, "user_policy_acceptances", `new-user_terms_${policyVersion}`)));
    await assertFails(getDoc(doc(db, "user_policy_acceptances", `someone-else_terms_${policyVersion}`)));
  });

  it("allows exact username availability reads during onboarding but denies collection listing", async () => {
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "usernames", "existingname"), { uid: "existing-user" });
    });
    const db = environment.authenticatedContext("new-signup").firestore();
    const available = await assertSucceeds(getDoc(doc(db, "usernames", "freshname")));
    const taken = await assertSucceeds(getDoc(doc(db, "usernames", "existingname")));

    expect(available.exists()).toBe(false);
    expect(taken.data()?.uid).toBe("existing-user");
    await assertFails(getDocs(collection(db, "usernames")));
  });

  it("allows an eligible one-time onboarding batch with immutable Terms acceptance", async () => {
    await assertSucceeds(submitOnboarding("new-adult", "1990-01-01"));
  });

  it("enforces normalized username uniqueness and keeps onboarding atomic", async () => {
    await assertSucceeds(submitOnboarding("membera", "1990-01-01", "Kanha_2050"));
    await assertFails(submitOnboarding("memberb", "1990-01-01", "kanha_2050"));
    const db = eligibleDb("membera");
    const reservation = await getDoc(doc(db, "usernames", "kanha_2050"));
    expect(reservation.data()?.uid).toBe("membera");
    await assertFails(setDoc(doc(db, "usernames", "support"), { uid: "membera", createdAt: serverTimestamp() }));
    await assertFails(setDoc(doc(db, "usernames", "Kanha_2050"), { uid: "membera", createdAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db, "usernames", "kanha_2050"), { uid: "memberb" }));
    await assertFails(deleteDoc(doc(db, "usernames", "kanha_2050")));
    await assertFails(submitOnboarding("fake-official", "1990-01-01", "cadux_support"));
    await assertFails(submitOnboarding("fake-deleted", "1990-01-01", "deleted_account2050"));
    await assertFails(getDoc(doc(environment.unauthenticatedContext().firestore(), "usernames", "kanha_2050")));
  });

  it("requires a new reservation before an atomic username change", async () => {
    await seedEligibleUser("member-a");
    const db = eligibleDb("member-a");
    const batch = writeBatch(db);
    batch.set(doc(db, "usernames", "membernew"), { uid: "member-a", createdAt: serverTimestamp() });
    batch.update(doc(db, "profiles", "member-a"), { username: "membernew", updatedAt: serverTimestamp() });
    batch.delete(doc(db, "usernames", "membera"));
    await assertSucceeds(batch.commit());
    expect((await getDoc(doc(db, "usernames", "membera"))).exists()).toBe(false);
    expect((await getDoc(doc(db, "usernames", "membernew"))).data()?.uid).toBe("member-a");
  });

  it("blocks profile status changes and avatars outside the supported emoji list", async () => {
    await seedEligibleUser("member-a");
    const db = eligibleDb("member-a");
    await assertFails(updateDoc(doc(db, "profiles", "member-a"), { accountStatus: "deleted", updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(doc(db, "profiles", "member-a"), { profileAvatar: "🚀", updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(doc(db, "profiles", "member-a"), { profileAvatar: "💣", updatedAt: serverTimestamp() }));
  });

  it("preserves historical messages for peers while denying the deleted account", async () => {
    await Promise.all([seedEligibleUser("delete-a"), seedEligibleUser("remain-b")]);
    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await deleteDoc(doc(db, "profiles", "delete-a"));
      await deleteDoc(doc(db, "user_private", "delete-a"));
      await deleteDoc(doc(db, "user_policy_acceptances", `delete-a_terms_${policyVersion}`));
      await deleteDoc(doc(db, "usernames", "deletea"));
      await setDoc(doc(db, "account_deletion_jobs", "delete-a"), { status: "completed" });
      await setDoc(doc(db, "conversations", "preserved-chat"), {
        ...directConversation(["remain-b"], "remain-b"),
        deletedParticipantCount: 1,
      });
      await setDoc(doc(db, "conversations", "preserved-chat", "messages", "historical"), {
        senderId: "deleted-account", kind: "user", text: "Historical message remains.",
        createdAt: Timestamp.now(), neverExpires: true, expiresAt: null,
      });
      await setDoc(doc(db, "conversations", "preserved-chat", "messages", "deletion-notice"), {
        senderId: "system", kind: "system", text: "This account has been deleted.",
        createdAt: Timestamp.now(), neverExpires: true, expiresAt: null,
      });
    });

    const peer = eligibleDb("remain-b");
    const [conversation, history, notice, formerProfile] = await Promise.all([
      getDoc(doc(peer, "conversations", "preserved-chat")),
      getDoc(doc(peer, "conversations", "preserved-chat", "messages", "historical")),
      getDoc(doc(peer, "conversations", "preserved-chat", "messages", "deletion-notice")),
      getDoc(doc(peer, "profiles", "delete-a")),
    ]);
    expect(conversation.data()?.memberIds).toEqual(["remain-b"]);
    expect(conversation.data()?.deletedParticipantCount).toBe(1);
    expect(history.data()?.text).toBe("Historical message remains.");
    expect(history.data()?.senderId).toBe("deleted-account");
    expect(notice.data()?.text).toBe("This account has been deleted.");
    expect(formerProfile.exists()).toBe(false);
    await assertFails(getDoc(doc(eligibleDb("delete-a"), "conversations", "preserved-chat")));
    await assertFails(getDoc(doc(eligibleDb("delete-a"), "user_private", "delete-a")));
    await assertFails(setDoc(doc(peer, "account_deletion_jobs", "remain-b"), { status: "completed" }));
  });

  it("rejects a self-declared under-18 date in the trusted rules", async () => {
    await assertFails(submitOnboarding("underage", "2012-01-01"));
  });

  it("prevents users from changing or deleting their policy audit record", async () => {
    await seedEligibleUser("member-a");
    const db = eligibleDb("member-a");
    const reference = doc(db, "user_policy_acceptances", `member-a_terms_${policyVersion}`);
    await assertFails(updateDoc(reference, { accepted: false }));
    await assertFails(deleteDoc(reference));
  });

  it("allows conversation members to read and send, but blocks outsiders and message edits", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b"), seedEligibleUser("outsider")]);
    const conversationId = "direct-test";
    const members = ["member-a", "member-b"];
    const dbA = eligibleDb("member-a");
    await assertSucceeds(setDoc(doc(dbA, "conversations", conversationId), directConversation(members, "member-a")));

    const conversationRef = doc(dbA, "conversations", conversationId);
    const messageRef = doc(collection(dbA, "conversations", conversationId, "messages"));
    const sendBatch = writeBatch(dbA);
    sendBatch.set(messageRef, {
      senderId: "member-a",
      text: "hello",
      createdAt: serverTimestamp(),
      neverExpires: true,
      expiresAt: null,
    });
    sendBatch.update(conversationRef, {
      lastMessageText: "hello",
      lastMessageId: messageRef.id,
      lastMessageSenderId: "member-a",
      lastMessageAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await assertSucceeds(sendBatch.commit());
    await assertSucceeds(getDoc(conversationRef));
    await assertFails(getDoc(doc(eligibleDb("outsider"), "conversations", conversationId)));
    await assertFails(updateDoc(messageRef, { text: "changed" }));
    await assertFails(deleteDoc(doc(eligibleDb("member-b"), "conversations", conversationId, "messages", messageRef.id)));
    await assertFails(deleteDoc(messageRef));
    await assertFails(updateDoc(conversationRef, {
      lastMessageText: "spoofed preview",
      lastMessageId: "not-a-message",
      lastMessageSenderId: "member-a",
      lastMessageAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    const deleteBatch = writeBatch(dbA);
    deleteBatch.delete(messageRef);
    deleteBatch.update(conversationRef, {
      lastMessageText: "Message deleted",
      lastMessageSenderId: "member-a",
      lastMessageAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await assertSucceeds(deleteBatch.commit());
    const deletedMessage = await assertSucceeds(getDoc(messageRef));
    expect(deletedMessage.exists()).toBe(false);
    await assertSucceeds(setDoc(doc(dbA, "conversations", conversationId, "memberState", "member-a"), {
      userId: "member-a", conversationId, lastReadMessageId: messageRef.id,
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
  });

  it("supports the two-account Start Chat flow on a deterministic DM id", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b"), seedEligibleUser("outsider")]);
    const dbA = eligibleDb("member-a");
    const dbB = eligibleDb("member-b");
    const conversationId = "dm_two-account-start-chat";
    const referenceA = doc(dbA, "conversations", conversationId);
    const referenceB = doc(dbB, "conversations", conversationId);
    const members = ["member-a", "member-b"];

    // Username resolution through the dedicated lookup collection.
    const reservation = await assertSucceeds(getDoc(doc(dbA, "usernames", "memberb")));
    expect(reservation.data()?.uid).toBe("member-b");
    await assertSucceeds(getDoc(doc(dbA, "profiles", "member-b")));

    // Regression: probing the not-yet-created conversation must return an
    // empty snapshot, not permission-denied, or Start Chat can never create it.
    const probe = await assertSucceeds(getDoc(referenceA));
    expect(probe.exists()).toBe(false);

    const createIfAbsent = (db: ReturnType<typeof eligibleDb>, createdBy: string) => runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(doc(db, "conversations", conversationId));
      if (!snapshot.exists()) transaction.set(doc(db, "conversations", conversationId), directConversation(members, createdBy));
      return conversationId;
    });
    await assertSucceeds(createIfAbsent(dbA, "member-a"));
    // Repeated clicks and the peer opening the same DM converge on one document.
    await assertSucceeds(createIfAbsent(dbA, "member-a"));
    await assertSucceeds(createIfAbsent(dbB, "member-b"));

    const created = await assertSucceeds(getDoc(referenceB));
    expect(created.data()?.memberIds).toEqual(members);
    expect(created.data()?.createdBy).toBe("member-a");
    await assertFails(getDoc(doc(eligibleDb("outsider"), "conversations", conversationId)));

    // Both participants can exchange messages on the shared conversation.
    const messageRef = doc(collection(dbB, "conversations", conversationId, "messages"));
    const sendBatch = writeBatch(dbB);
    sendBatch.set(messageRef, {
      senderId: "member-b",
      text: "hi from B",
      createdAt: serverTimestamp(),
      neverExpires: true,
      expiresAt: null,
    });
    sendBatch.update(referenceB, {
      lastMessageText: "hi from B",
      lastMessageId: messageRef.id,
      lastMessageSenderId: "member-b",
      lastMessageAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await assertSucceeds(sendBatch.commit());
    const received = await assertSucceeds(getDoc(doc(dbA, "conversations", conversationId, "messages", messageRef.id)));
    expect(received.data()?.text).toBe("hi from B");
  });

  it("isolates read state, nicknames, and hidden messages to the owning conversation member", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b"), seedEligibleUser("outsider")]);
    const conversationId = "dm-member-state";
    const dbA = eligibleDb("member-a");
    const dbB = eligibleDb("member-b");
    const ref = doc(dbA, "conversations", conversationId);
    await assertSucceeds(setDoc(ref, directConversation(["member-a", "member-b"], "member-a")));
    const messageRef = doc(dbA, "conversations", conversationId, "messages", "message-one");
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "conversations", conversationId, "messages", "message-one"), {
        senderId: "member-b", text: "hello", createdAt: Timestamp.now(), neverExpires: true, expiresAt: null,
      });
    });

    const stateRef = doc(dbA, "conversations", conversationId, "memberState", "member-a");
    await assertSucceeds(setDoc(stateRef, {
      userId: "member-a", conversationId, lastReadMessageId: "message-one",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    const nicknameRef = doc(dbA, "conversations", conversationId, "memberState", "member-a", "nicknames", "member-b");
    await assertSucceeds(setDoc(nicknameRef, {
      userId: "member-a", conversationId, otherUserId: "member-b", nickname: "My Best Friend 💚", updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(dbA, "conversations", conversationId, "memberState", "member-a", "nicknames", "member-bad"), {
      userId: "member-a", conversationId, otherUserId: "member-b", nickname: "   ", updatedAt: serverTimestamp(),
    }));
    const nicknameQuery = query(
      collection(dbA, "conversations", conversationId, "memberState", "member-a", "nicknames"),
      where("userId", "==", "member-a"), limit(20),
    );
    expect((await assertSucceeds(getDocs(nicknameQuery))).size).toBe(1);

    const hiddenRef = doc(dbA, "conversations", conversationId, "memberState", "member-a", "hiddenMessages", "message-one");
    await assertSucceeds(setDoc(hiddenRef, {
      userId: "member-a", conversationId, messageId: "message-one", hiddenAt: serverTimestamp(),
    }));
    const hiddenQuery = query(
      collection(dbA, "conversations", conversationId, "memberState", "member-a", "hiddenMessages"),
      where("userId", "==", "member-a"),
    );
    expect((await assertSucceeds(getDocs(hiddenQuery))).size).toBe(1);
    await assertFails(getDocs(query(
      collection(dbB, "conversations", conversationId, "memberState", "member-a", "hiddenMessages"),
      where("userId", "==", "member-a"),
    )));
    await assertFails(getDoc(doc(dbB, "conversations", conversationId, "memberState", "member-a")));
    await assertFails(getDoc(doc(dbB, "conversations", conversationId, "memberState", "member-a", "nicknames", "member-b")));
    await assertFails(getDoc(doc(eligibleDb("outsider"), "conversations", conversationId, "memberState", "member-a", "hiddenMessages", "message-one")));
    await assertFails(updateDoc(hiddenRef, { userId: "member-b" }));
    await assertFails(deleteDoc(hiddenRef));
    await assertFails(setDoc(doc(dbA, "conversations", conversationId, "memberState", "member-a", "nicknames", "outsider"), {
      userId: "member-a", conversationId, otherUserId: "outsider", nickname: "Not a member", updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(stateRef, { userId: "member-b", updatedAt: serverTimestamp() }));
    expect((await assertSucceeds(getDoc(messageRef))).data()?.text).toBe("hello");

    const outsiderDb = eligibleDb("outsider");
    const receiptRefA = doc(dbA, "conversations", conversationId, "readReceipts", "member-a");
    await assertSucceeds(setDoc(receiptRefA, {
      userId: "member-a", conversationId, lastReadMessageId: "message-one",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    expect((await assertSucceeds(getDoc(doc(dbB, "conversations", conversationId, "readReceipts", "member-a")))).data()?.lastReadMessageId).toBe("message-one");
    expect((await assertSucceeds(getDocs(query(collection(dbB, "conversations", conversationId, "readReceipts"), limit(50))))).size).toBe(1);
    await assertFails(getDocs(collection(dbB, "conversations", conversationId, "readReceipts")));
    await assertFails(getDocs(query(collection(dbB, "conversations", conversationId, "readReceipts"), limit(51))));
    await assertFails(setDoc(doc(dbB, "conversations", conversationId, "readReceipts", "member-a"), {
      userId: "member-a", conversationId, lastReadMessageId: "message-one",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(getDoc(doc(outsiderDb, "conversations", conversationId, "readReceipts", "member-a")));
    await assertFails(getDocs(query(collection(outsiderDb, "conversations", conversationId, "readReceipts"), limit(50))));
    await assertFails(setDoc(doc(outsiderDb, "conversations", conversationId, "readReceipts", "outsider"), {
      userId: "outsider", conversationId, lastReadMessageId: "message-one",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(getDoc(doc(environment.unauthenticatedContext().firestore(), "conversations", conversationId, "readReceipts", "member-a")));

    // Create validation failures before member-b creates its receipt.
    const receiptRefB = doc(dbB, "conversations", conversationId, "readReceipts", "member-b");
    await assertFails(setDoc(receiptRefB, {
      userId: "member-b", conversationId, lastReadMessageId: "message-one",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(receiptRefB, {
      userId: "member-b", conversationId, lastReadMessageId: "a".repeat(129),
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(receiptRefB, {
      userId: "member-b", conversationId, lastReadMessageId: "message-one",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(), extra: true,
    }));

    // Update consistency, markConversationRead transaction compatibility (create + update), and field/size bounds.
    await assertSucceeds(runTransaction(dbB, async (transaction) => {
      const stateRefB = doc(dbB, "conversations", conversationId, "memberState", "member-b");
      const [existingState, existingReceipt] = await Promise.all([
        transaction.get(stateRefB),
        transaction.get(receiptRefB),
      ]);
      expect(existingState.exists()).toBe(false);
      expect(existingReceipt.exists()).toBe(false);
      const payload = {
        userId: "member-b", conversationId, lastReadMessageId: "message-one",
        lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
      };
      transaction.set(stateRefB, payload);
      transaction.set(receiptRefB, payload);
    }));
    await assertSucceeds(runTransaction(dbB, async (transaction) => {
      const stateRefB = doc(dbB, "conversations", conversationId, "memberState", "member-b");
      const [existingState, existingReceipt] = await Promise.all([
        transaction.get(stateRefB),
        transaction.get(receiptRefB),
      ]);
      expect(existingState.exists()).toBe(true);
      expect(existingReceipt.exists()).toBe(true);
      const payload = {
        userId: "member-b", conversationId, lastReadMessageId: "message_two",
        lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
      };
      transaction.set(stateRefB, payload);
      transaction.set(receiptRefB, payload);
    }));
    await assertSucceeds(updateDoc(receiptRefA, {
      lastReadMessageId: "message_two-2",
      lastReadAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(receiptRefA, { userId: "member-b", lastReadAt: serverTimestamp(), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(receiptRefA, { conversationId: "other-conversation", lastReadAt: serverTimestamp(), updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(receiptRefA, { lastReadMessageId: "message-three", updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(receiptRefA, { lastReadMessageId: "message-three", lastReadAt: Timestamp.fromMillis(1), updatedAt: serverTimestamp() }));
    await assertFails(setDoc(receiptRefA, {
      userId: "member-a", conversationId, lastReadMessageId: "message-three",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(), extra: "forbidden",
    }));
    await assertFails(setDoc(receiptRefA, {
      userId: "member-a", conversationId, lastReadMessageId: "",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(receiptRefA, {
      userId: "member-a", conversationId, lastReadMessageId: "a".repeat(129),
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(receiptRefA, {
      userId: "member-a", conversationId, lastReadMessageId: "bad/id",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(receiptRefA, {
      userId: "member-a", conversationId, lastReadMessageId: "bad id",
      lastReadAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(receiptRefA, {
      lastReadMessageId: 123,
      lastReadAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(receiptRefA));
  });

  it("keeps locked and deleted conversations private to the acting participant", async () => {
    await Promise.all([seedEligibleUser("lock-owner"), seedEligibleUser("lock-peer")]);
    const conversationId = "dm-private-chat-controls";
    const ownerDb = eligibleDb("lock-owner");
    const peerDb = eligibleDb("lock-peer");
    await assertSucceeds(setDoc(
      doc(ownerDb, "conversations", conversationId),
      directConversation(["lock-owner", "lock-peer"], "lock-owner"),
    ));

    const ownerState = doc(ownerDb, "conversations", conversationId, "memberState", "lock-owner");
    await assertSucceeds(setDoc(ownerState, {
      userId: "lock-owner",
      conversationId,
      lastReadMessageId: null,
      lastReadAt: null,
      muted: false,
      locked: true,
      lockSalt: "0123456789abcdef0123456789abcdef",
      lockVerifier: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      deletedAt: null,
      updatedAt: serverTimestamp(),
    }));
    expect((await assertSucceeds(getDoc(ownerState))).data()?.locked).toBe(true);
    await assertFails(updateDoc(ownerState, {
      lockVerifier: "plaintext",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(getDoc(doc(peerDb, "conversations", conversationId, "memberState", "lock-owner")));

    await assertSucceeds(updateDoc(ownerState, {
      locked: false,
      deletedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    expect((await assertSucceeds(getDoc(ownerState))).data()?.deletedAt).toBeTruthy();
    await assertFails(updateDoc(doc(peerDb, "conversations", conversationId, "memberState", "lock-owner"), {
      deletedAt: null,
      updatedAt: serverTimestamp(),
    }));
  });

  it("isolates cleared and individually hidden call history to the signed-in account", async () => {
    await Promise.all([seedEligibleUser("call-owner"), seedEligibleUser("call-peer")]);
    const ownerDb = eligibleDb("call-owner");
    const peerDb = eligibleDb("call-peer");
    const historyState = doc(ownerDb, "call_history_state", "call-owner");
    await assertSucceeds(setDoc(historyState, {
      userId: "call-owner",
      clearedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    const hiddenCall = doc(ownerDb, "call_history_state", "call-owner", "hiddenCalls", "call_test_123");
    await assertSucceeds(setDoc(hiddenCall, {
      userId: "call-owner",
      callId: "call_test_123",
      hiddenAt: serverTimestamp(),
    }));
    expect((await assertSucceeds(getDocs(collection(ownerDb, "call_history_state", "call-owner", "hiddenCalls")))).size).toBe(1);
    await assertFails(getDoc(doc(peerDb, "call_history_state", "call-owner")));
    await assertFails(getDoc(doc(peerDb, "call_history_state", "call-owner", "hiddenCalls", "call_test_123")));
    await assertFails(setDoc(doc(peerDb, "call_history_state", "call-peer", "hiddenCalls", "call_test_123"), {
      userId: "call-owner",
      callId: "call_test_123",
      hiddenAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(hiddenCall));
  });

  it("keeps expiring-message queries denied until an expiry-aware trusted reader exists", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b")]);
    const db = eligibleDb("member-a");
    const conversationRef = doc(db, "conversations", "expiring-listener-test");
    await assertSucceeds(setDoc(conversationRef, {
      ...directConversation(["member-a", "member-b"], "member-a"),
      disappearingAfterSeconds: 60,
    }));
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "conversations", "expiring-listener-test", "messages", "live-message"), {
        senderId: "member-b",
        text: "Still visible",
        createdAt: Timestamp.now(),
        neverExpires: false,
        expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
      });
    });

    const messages = collection(db, "conversations", "expiring-listener-test", "messages");
    const clientNowQuery = query(messages,
      where("neverExpires", "==", false),
      where("expiresAt", ">", Timestamp.now()),
      orderBy("expiresAt"),
      orderBy("createdAt", "desc"),
      limit(100),
    );
    const clientNowResult = await getDocs(clientNowQuery).then(() => "allowed", (error: { code?: string }) => `denied:${error.code ?? "unknown"}`);
    expect(clientNowResult).toContain("denied:");

    const safeFutureFloor = Timestamp.fromMillis(Date.now() + 2_000);
    const liveQuery = query(messages,
      where("neverExpires", "==", false),
      where("expiresAt", ">", safeFutureFloor),
      orderBy("expiresAt"),
      orderBy("createdAt", "desc"),
      limit(100),
    );
    const liveResult = await getDocs(liveQuery).then(
      (snapshot) => snapshot.docs.map((message) => message.id),
      (error: { code?: string }) => `denied:${error.code ?? "unknown"}`,
    );
    expect(liveResult).toBe("denied:permission-denied");
  });

  it("allows conversation members to list permanent messages ordered by createdAt descending", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b")]);
    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "conversations", "ordered-perm-test"), directConversation(["member-a", "member-b"], "member-a"));
      await setDoc(doc(db, "conversations", "ordered-perm-test", "messages", "m-01"), {
        senderId: "member-a",
        text: "First message",
        createdAt: Timestamp.fromMillis(1000),
        neverExpires: true,
        expiresAt: null,
      });
    });

    const dbA = eligibleDb("member-a");
    const orderedPermQuery = query(
      collection(dbA, "conversations", "ordered-perm-test", "messages"),
      where("neverExpires", "==", true),
      where("expiresAt", "==", null),
      orderBy("createdAt", "desc"),
      limit(100),
    );
    const snap = await assertSucceeds(getDocs(orderedPermQuery));
    expect(snap.docs.map((item) => item.id)).toEqual(["m-01"]);
  });

  it("blocks conversation creation when the target is pending deletion even if its profile is active", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-d")]);
    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "account_deletion_jobs", "member-d"), { status: "pending" });
    });
    const dbA = eligibleDb("member-a");
    await assertFails(setDoc(doc(dbA, "conversations", "dm_deleted-target"), directConversation(["member-a", "member-d"], "member-a")));
    await assertFails(setDoc(doc(eligibleDb("member-d"), "conversations", "dm_deleted-target"), directConversation(["member-a", "member-d"], "member-d")));
  });

  it("does not allow a group creator to add members through a client update", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b"), seedEligibleUser("member-c")]);
    const db = eligibleDb("member-a");
    const reference = doc(db, "conversations", "group-test");
    await assertSucceeds(setDoc(reference, {
      ...directConversation(["member-a", "member-b"], "member-a"),
      kind: "group",
      title: "Team",
    }));
    await assertFails(updateDoc(reference, {
      memberIds: ["member-a", "member-b", "member-c"],
      updatedAt: serverTimestamp(),
    }));
  });

  it("requires generic previews for disappearing messages", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b")]);
    const db = eligibleDb("member-a");
    const conversationRef = doc(db, "conversations", "expiring-direct");
    await assertSucceeds(setDoc(conversationRef, directConversation(["member-a", "member-b"], "member-a")));
    await assertSucceeds(updateDoc(conversationRef, { disappearingAfterSeconds: 60, updatedAt: serverTimestamp() }));

    const messageRef = doc(collection(db, "conversations", "expiring-direct", "messages"));
    const validBatch = writeBatch(db);
    validBatch.set(messageRef, {
      senderId: "member-a",
      text: "This text will disappear",
      createdAt: serverTimestamp(),
      neverExpires: false,
      expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    });
    validBatch.update(conversationRef, {
      lastMessageText: "Disappearing message",
      lastMessageId: messageRef.id,
      lastMessageSenderId: "member-a",
      lastMessageAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await assertSucceeds(validBatch.commit());

    const invalidMessageRef = doc(collection(db, "conversations", "expiring-direct", "messages"));
    const invalidBatch = writeBatch(db);
    invalidBatch.set(invalidMessageRef, {
      senderId: "member-a",
      text: "This text will also disappear",
      createdAt: serverTimestamp(),
      neverExpires: false,
      expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    });
    invalidBatch.update(conversationRef, {
      lastMessageText: "This text will also disappear",
      lastMessageId: invalidMessageRef.id,
      lastMessageSenderId: "member-a",
      lastMessageAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await assertFails(invalidBatch.commit());
  });

  it("requires every initial group member to have an eligible onboarding profile", async () => {
    await seedEligibleUser("member-a");
    await seedEligibleUser("member-b");
    const db = eligibleDb("member-a");
    const valid = doc(db, "conversations", "valid-group");
    const invalid = doc(db, "conversations", "unknown-member-group");
    await assertSucceeds(setDoc(valid, {
      ...directConversation(["member-a", "member-b"], "member-a"),
      kind: "group",
      title: "Team",
    }));
    await assertFails(setDoc(invalid, {
      ...directConversation(["member-a", "not-onboarded"], "member-a"),
      kind: "group",
      title: "Team",
    }));
  });

  it("enforces Cadux Notes schema, ownership, and validation on create, update, and delete", async () => {
    await Promise.all([seedEligibleUser("note-owner"), seedEligibleUser("other-user")]);
    const ownerDb = eligibleDb("note-owner");
    const otherDb = eligibleDb("other-user");
    const unauthDb = environment.unauthenticatedContext().firestore();
    const noteRef = doc(ownerDb, "notes", "note-owner");

    // Ineligible / unauthenticated users cannot create or read notes.
    await assertFails(setDoc(doc(eligibleDb("not-onboarded"), "notes", "not-onboarded"), {
      id: "not-onboarded", userId: "not-onboarded", text: "Hi", color: "obsidian",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(getDoc(doc(unauthDb, "notes", "note-owner")));

    // Invalid create payloads are rejected.
    await assertFails(setDoc(noteRef, {
      id: "note-owner", userId: "note-owner", text: "   \n\t ", color: "obsidian",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(noteRef, {
      id: "note-owner", userId: "note-owner", text: "x".repeat(121), color: "obsidian",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(noteRef, {
      id: "note-owner", userId: "note-owner", text: "Hello", color: "neon",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(noteRef, {
      id: "note-owner", userId: "other-user", text: "Hello", color: "obsidian",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(noteRef, {
      id: "other-user", userId: "note-owner", text: "Hello", color: "obsidian",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(noteRef, {
      id: "note-owner", userId: "note-owner", text: "Hello",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(noteRef, {
      id: "note-owner", userId: "note-owner", text: "Hello", color: "obsidian",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(), extra: "bad",
    }));
    await assertFails(setDoc(noteRef, {
      id: "note-owner", userId: "note-owner", text: "Hello", color: "obsidian",
      createdAt: Timestamp.fromMillis(1), updatedAt: serverTimestamp(),
    }));

    // Owner can create a valid 120-char note and read it back.
    await assertSucceeds(createActiveTestNote("note-owner", "a".repeat(120), "terracotta"));
    const createdSnap = await assertSucceeds(getDoc(noteRef));
    expect(createdSnap.data()?.color).toBe("terracotta");

    // Non-owner cannot overwrite or delete another user's note.
    await assertFails(setDoc(doc(otherDb, "notes", "note-owner"), {
      id: "note-owner", userId: "note-owner", text: "Hijacked", color: "cream",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(otherDb, "notes", "note-owner"), {
      text: "Hijacked", updatedAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(doc(otherDb, "notes", "note-owner")));

    // Update preserves createdAt and enforces all schema/validation checks.
    await assertSucceeds(updateDoc(noteRef, {
      text: "Updated note!",
      color: "amber",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      expiresAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      text: "Updated note!",
      color: "amber",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      userId: "other-user",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      id: "other-user",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      text: "   ",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      text: "x".repeat(121),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      color: "invalid-color",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(noteRef, {
      text: "Spoofed time",
      updatedAt: Timestamp.fromMillis(1),
    }));
    await assertFails(updateDoc(noteRef, {
      text: "Extra field",
      extra: true,
      updatedAt: serverTimestamp(),
    }));

    // Owner can delete their own note.
    await assertSucceeds(deleteDoc(noteRef));
    expect((await assertSucceeds(getDoc(noteRef))).exists()).toBe(false);
  });

  it("allows authenticated accounts to read active notes while denying unauthenticated access and listing", async () => {
    await Promise.all([
      seedEligibleUser("dm-alpha"),
      seedEligibleUser("dm-zeta"),
      seedEligibleUser("dm-silent"),
      seedEligibleUser("stranger"),
      seedEligibleUser("nCBY9T4nUF2LzBcPvMYQsyRQuiNy"),
      seedEligibleUser("fIp6JWVCzr158iUjcaBhz9FAydVt"),
    ]);
    const dbAlpha = eligibleDb("dm-alpha");
    const dbZeta = eligibleDb("dm-zeta");
    const dbStranger = eligibleDb("stranger");
    const dbMixedCaseViewer = eligibleDb("nCBY9T4nUF2LzBcPvMYQsyRQuiNy");

    const dmIdAlphaZeta = directConversationId("dm-alpha", "dm-zeta");
    const dmIdAlphaSilent = directConversationId("dm-alpha", "dm-silent");
    const dmIdMixedCase = directConversationId("nCBY9T4nUF2LzBcPvMYQsyRQuiNy", "fIp6JWVCzr158iUjcaBhz9FAydVt");
    await assertSucceeds(setDoc(doc(dbAlpha, "conversations", dmIdAlphaZeta), directConversation(["dm-alpha", "dm-zeta"], "dm-alpha")));
    await assertSucceeds(setDoc(doc(dbAlpha, "conversations", dmIdAlphaSilent), directConversation(["dm-alpha", "dm-silent"], "dm-alpha")));
    await assertSucceeds(setDoc(doc(dbMixedCaseViewer, "conversations", dmIdMixedCase), directConversation(["nCBY9T4nUF2LzBcPvMYQsyRQuiNy", "fIp6JWVCzr158iUjcaBhz9FAydVt"], "nCBY9T4nUF2LzBcPvMYQsyRQuiNy")));

    await assertSucceeds(createActiveTestNote("dm-alpha", "Alpha note", "sage"));
    await assertSucceeds(createActiveTestNote("dm-zeta", "Zeta note", "cobalt"));
    await assertSucceeds(createActiveTestNote("fIp6JWVCzr158iUjcaBhz9FAydVt", "Mixed-case note", "sage"));
    await assertSucceeds(setDoc(doc(dbAlpha, "notes", "dm-alpha", "connections", "dm-zeta"), {
      authorId: "dm-alpha", viewerId: "dm-zeta", conversationId: dmIdAlphaZeta, updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(setDoc(doc(dbZeta, "notes", "dm-zeta", "connections", "dm-alpha"), {
      authorId: "dm-zeta", viewerId: "dm-alpha", conversationId: dmIdAlphaZeta, updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(setDoc(doc(dbAlpha, "notes", "dm-alpha", "connections", "dm-silent"), {
      authorId: "dm-alpha", viewerId: "dm-silent", conversationId: dmIdAlphaSilent, updatedAt: serverTimestamp(),
    }));
    const mixedCasePeer = eligibleDb("fIp6JWVCzr158iUjcaBhz9FAydVt");
    await assertSucceeds(setDoc(doc(mixedCasePeer, "notes", "fIp6JWVCzr158iUjcaBhz9FAydVt", "connections", "nCBY9T4nUF2LzBcPvMYQsyRQuiNy"), {
      authorId: "fIp6JWVCzr158iUjcaBhz9FAydVt",
      viewerId: "nCBY9T4nUF2LzBcPvMYQsyRQuiNy",
      conversationId: dmIdMixedCase,
      updatedAt: serverTimestamp(),
    }));

    await assertSucceeds(getDoc(doc(dbAlpha, "notes", "dm-zeta", "connections", "dm-alpha")));
    await assertSucceeds(getDoc(doc(dbZeta, "notes", "dm-alpha", "connections", "dm-zeta")));

    // Active notes are readable across authenticated accounts in either UID direction.
    expect((await assertSucceeds(getDoc(doc(dbAlpha, "notes", "dm-zeta")))).data()?.text).toBe("Zeta note");
    expect((await assertSucceeds(getDoc(doc(dbZeta, "notes", "dm-alpha")))).data()?.text).toBe("Alpha note");
    expect((await assertSucceeds(getDoc(doc(dbMixedCaseViewer, "notes", "fIp6JWVCzr158iUjcaBhz9FAydVt")))).data()?.text).toBe("Mixed-case note");

    // Eligible peers can safely probe missing note documents, which lets the
    // UI subscribe directly without relying on connection metadata.
    expect((await assertSucceeds(getDoc(doc(dbAlpha, "notes", "dm-silent")))).exists()).toBe(false);

    // Any authenticated account can read an active note; collection listing remains forbidden.
    expect((await assertSucceeds(getDoc(doc(dbStranger, "notes", "dm-alpha")))).data()?.text).toBe("Alpha note");
    expect((await assertSucceeds(getDoc(doc(eligibleDb("not-onboarded"), "notes", "dm-alpha")))).data()?.text).toBe("Alpha note");
    expect((await assertSucceeds(getDoc(doc(dbStranger, "notes", "nonexistent-user")))).exists()).toBe(false);
    await assertFails(getDocs(collection(dbAlpha, "notes")));
    await assertFails(getDocs(collection(dbStranger, "notes")));
  });

  it("denies owner and peer reads immediately after a note's 16-hour expiry", async () => {
    await Promise.all([seedEligibleUser("expiry-owner"), seedEligibleUser("expiry-peer")]);
    const ownerDb = eligibleDb("expiry-owner");
    const peerDb = eligibleDb("expiry-peer");
    const noteRef = await createActiveTestNote("expiry-owner", "Expiring note", "sage");
    const active = await getDoc(noteRef);
    const createdAt = active.data()?.createdAt as Timestamp;
    const expiresAt = active.data()?.expiresAt as Timestamp;
    expect(expiresAt.toMillis() - createdAt.toMillis()).toBe(16 * 60 * 60 * 1000);
    expect((await assertSucceeds(getDoc(doc(peerDb, "notes", "expiry-owner")))).data()?.text).toBe("Expiring note");

    await environment.withSecurityRulesDisabled(async (context) => {
      await updateDoc(doc(context.firestore(), "notes", "expiry-owner"), {
        createdAt: Timestamp.fromMillis(Date.now() - 17 * 60 * 60 * 1000),
        expiresAt: Timestamp.fromMillis(Date.now() - 60_000),
      });
    });
    await assertFails(getDoc(doc(ownerDb, "notes", "expiry-owner")));
    await assertFails(getDoc(doc(peerDb, "notes", "expiry-owner")));

    await assertSucceeds(updateDoc(doc(ownerDb, "notes", "expiry-owner"), {
      text: "Republished note",
      color: "plum",
      createdAt: serverTimestamp(),
      expiresAt: null,
      status: "initializing",
      updatedAt: serverTimestamp(),
    }));
    const republished = await assertSucceeds(getDoc(doc(ownerDb, "notes", "expiry-owner")));
    const republishedAt = republished.data()?.createdAt as Timestamp;
    expect(republished.data()?.status).toBe("initializing");
    await assertSucceeds(updateDoc(doc(ownerDb, "notes", "expiry-owner"), {
      expiresAt: Timestamp.fromMillis(republishedAt.toMillis() + 16 * 60 * 60 * 1000),
      status: "active",
      updatedAt: serverTimestamp(),
    }));
    expect((await assertSucceeds(getDoc(doc(peerDb, "notes", "expiry-owner")))).data()?.text).toBe("Republished note");
  });

  it("enforces verified group connections for note discovery and collectionGroup queries", async () => {
    await Promise.all([
      seedEligibleUser("group-author"),
      seedEligibleUser("group-peer"),
      seedEligibleUser("group-other"),
      seedEligibleUser("stranger"),
    ]);
    const authorDb = eligibleDb("group-author");
    const peerDb = eligibleDb("group-peer");
    const strangerDb = eligibleDb("stranger");

    const groupRef1 = doc(authorDb, "conversations", "notes-group-1");
    await assertSucceeds(setDoc(groupRef1, {
      ...directConversation(["group-author", "group-peer"], "group-author"),
      kind: "group",
      title: "Group One",
    }));
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "conversations", "notes-group-2"), {
        ...directConversation(["group-author", "group-peer", "group-other"], "group-author"),
        kind: "group",
        title: "Group Two",
      });
    });

    await assertSucceeds(createActiveTestNote("group-author", "Group note", "plum"));

    // Cannot create a note connection to a non-member, non-existent conversation, or self.
    await assertFails(setDoc(doc(authorDb, "notes", "group-author", "connections", "stranger"), {
      authorId: "group-author", viewerId: "stranger", conversationId: "notes-group-1", updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(authorDb, "notes", "group-author", "connections", "group-peer"), {
      authorId: "group-author", viewerId: "group-peer", conversationId: "missing-group", updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(authorDb, "notes", "group-author", "connections", "group-author"), {
      authorId: "group-author", viewerId: "group-author", conversationId: "notes-group-1", updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(authorDb, "notes", "group-author", "connections", "group-peer"), {
      authorId: "group-author", viewerId: "group-peer", conversationId: "notes-group-1",
      updatedAt: serverTimestamp(), extra: true,
    }));

    // Active notes are readable independently of connection discovery metadata.
    expect((await assertSucceeds(getDoc(doc(peerDb, "notes", "group-author")))).data()?.text).toBe("Group note");
    await assertFails(getDoc(doc(peerDb, "notes", "group-author", "connections", "group-peer")));

    // Author writes verified connection for group-peer.
    const connectionRef = doc(authorDb, "notes", "group-author", "connections", "group-peer");
    await assertSucceeds(setDoc(connectionRef, {
      authorId: "group-author",
      viewerId: "group-peer",
      conversationId: "notes-group-1",
      updatedAt: serverTimestamp(),
    }));

    // Group peer can read the connection doc, discover it via viewer-filtered collectionGroup, and read the author's note.
    expect((await assertSucceeds(getDoc(doc(peerDb, "notes", "group-author", "connections", "group-peer")))).data()?.conversationId).toBe("notes-group-1");
    const peerGroupQuery = query(collectionGroup(peerDb, "connections"), where("viewerId", "==", "group-peer"));
    const peerConnections = await assertSucceeds(getDocs(peerGroupQuery));
    expect(peerConnections.size).toBe(1);
    expect(peerConnections.docs[0]?.data().authorId).toBe("group-author");
    expect((await assertSucceeds(getDoc(doc(peerDb, "notes", "group-author")))).data()?.text).toBe("Group note");

    // Author can list their own connections and update conversationId to another shared group.
    expect((await assertSucceeds(getDocs(collection(authorDb, "notes", "group-author", "connections")))).size).toBe(1);
    await assertSucceeds(setDoc(connectionRef, {
      authorId: "group-author",
      viewerId: "group-peer",
      conversationId: "notes-group-2",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(connectionRef, { authorId: "group-peer", updatedAt: serverTimestamp() }));
    await assertFails(updateDoc(connectionRef, { viewerId: "group-other", updatedAt: serverTimestamp() }));

    // Peer cannot write/delete connection docs or list the author's full connections subcollection.
    await assertFails(deleteDoc(doc(peerDb, "notes", "group-author", "connections", "group-peer")));
    await assertFails(getDocs(collection(peerDb, "notes", "group-author", "connections")));

    // Stranger cannot read connection docs or run unfiltered / cross-user collectionGroup queries.
    await assertFails(getDoc(doc(strangerDb, "notes", "group-author", "connections", "group-peer")));
    await assertFails(getDoc(doc(strangerDb, "notes", "group-author", "connections", "stranger")));
    expect((await assertSucceeds(getDoc(doc(strangerDb, "notes", "group-author")))).data()?.text).toBe("Group note");
    await assertFails(getDocs(collectionGroup(strangerDb, "connections")));
    await assertFails(getDocs(query(collectionGroup(strangerDb, "connections"), where("viewerId", "==", "group-peer"))));

    // Removing group-peer from the shared group immediately revokes connection access.
    await environment.withSecurityRulesDisabled(async (context) => {
      await updateDoc(doc(context.firestore(), "conversations", "notes-group-2"), {
        memberIds: ["group-author", "group-other"],
      });
    });
    expect((await assertSucceeds(getDoc(doc(peerDb, "notes", "group-author")))).data()?.text).toBe("Group note");
    await assertFails(getDoc(doc(peerDb, "notes", "group-author", "connections", "group-peer")));

    // Author can delete connections and note cleanly.
    await assertSucceeds(deleteDoc(connectionRef));
    await assertSucceeds(deleteDoc(doc(authorDb, "notes", "group-author")));
  });

  it("validates Google profile photos, notification settings, mute states, message replies, and notification tokens", async () => {
    await Promise.all([seedEligibleUser("member-a"), seedEligibleUser("member-b"), seedEligibleUser("outsider")]);
    const dbA = eligibleDb("member-a");
    const dbB = eligibleDb("member-b");
    const dbOut = eligibleDb("outsider");

    // 1. Google profile photo validation on /profiles/{userId}
    const validGoogleUrl = "https://lh3.googleusercontent.com/a/ACg8ocKtestAvatarPhoto=s96-c";
    await assertSucceeds(updateDoc(doc(dbA, "profiles", "member-a"), {
      avatarSource: "google",
      googlePhotoUrl: validGoogleUrl,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(dbA, "profiles", "member-a"), {
      avatarSource: "google",
      googlePhotoUrl: "javascript:alert(1)",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(dbA, "profiles", "member-a"), {
      avatarSource: "google",
      googlePhotoUrl: "https://evil.example.com/photo.png",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(dbB, "profiles", "member-a"), {
      avatarSource: "emoji",
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(doc(dbA, "profiles", "member-a"), {
      avatarSource: "emoji",
      profileAvatar: "🚀",
      updatedAt: serverTimestamp(),
    }));

    // 2. Notification settings on /user_settings/{userId}
    await assertSucceeds(setDoc(doc(dbA, "user_settings", "member-a"), {
      theme: "dark",
      notificationsEnabled: true,
      inAppNotifications: true,
      showMessagePreview: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(dbA, "user_settings", "member-a"), {
      showMessagePreview: "yes",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(dbA, "user_settings", "member-a"), {
      notificationsEnabled: false,
      createdAt: Timestamp.fromMillis(1000),
      updatedAt: serverTimestamp(),
    }));

    // 3. Conversation mute & reply messages
    const convA = directConversation(["member-a", "member-b"], "member-a");
    await assertSucceeds(setDoc(doc(dbA, "conversations", "dm-reply-test"), convA));
    await assertSucceeds(setDoc(doc(dbA, "conversations", "dm-reply-other"), convA));

    // Unread mute toggle on memberState
    await assertSucceeds(setDoc(doc(dbA, "conversations", "dm-reply-test", "memberState", "member-a"), {
      userId: "member-a",
      conversationId: "dm-reply-test",
      lastReadMessageId: null,
      lastReadAt: null,
      muted: true,
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(doc(dbA, "conversations", "dm-reply-test", "memberState", "member-a"), {
      muted: false,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(dbB, "conversations", "dm-reply-test", "memberState", "member-a"), {
      userId: "member-a",
      conversationId: "dm-reply-test",
      lastReadMessageId: null,
      lastReadAt: null,
      muted: true,
      updatedAt: serverTimestamp(),
    }));

    // Create original message & valid reply vs invalid cross-conversation/missing reply
    const parentRef = doc(dbB, "conversations", "dm-reply-test", "messages", "orig-1");
    await assertSucceeds(setDoc(parentRef, {
      senderId: "member-b",
      text: "Original prompt",
      createdAt: serverTimestamp(),
      neverExpires: true,
      expiresAt: null,
    }));
    await assertSucceeds(setDoc(doc(dbA, "conversations", "dm-reply-test", "messages", "reply-1"), {
      senderId: "member-a",
      text: "Direct reply",
      parentMessageId: "orig-1",
      replyTo: {
        messageId: "orig-1",
        senderId: "member-b",
        senderName: "@memberb",
        textPreview: "Original prompt",
      },
      createdAt: serverTimestamp(),
      neverExpires: true,
      expiresAt: null,
    }));
    // Cross-conversation or non-existent parentMessageId must fail
    await assertFails(setDoc(doc(dbA, "conversations", "dm-reply-other", "messages", "cross-reply"), {
      senderId: "member-a",
      text: "Cross-chat spoof",
      parentMessageId: "orig-1",
      createdAt: serverTimestamp(),
      neverExpires: true,
      expiresAt: null,
    }));
    await assertFails(setDoc(doc(dbA, "conversations", "dm-reply-test", "messages", "orphan-reply"), {
      senderId: "member-a",
      text: "Missing parent",
      parentMessageId: "does-not-exist",
      createdAt: serverTimestamp(),
      neverExpires: true,
      expiresAt: null,
    }));

    // 4. Owner-isolated notificationTokens/{tokenId}
    const tokenId = "a".repeat(40);
    await assertSucceeds(setDoc(doc(dbA, "users", "member-a", "notificationTokens", tokenId), {
      token: "fcm_token_placeholder_0123456789abcdef",
      platform: "web",
      updatedAt: serverTimestamp(),
    }));
    expect((await assertSucceeds(getDocs(query(collection(dbA, "users", "member-a", "notificationTokens"), limit(20))))).size).toBe(1);
    await assertFails(getDoc(doc(dbOut, "users", "member-a", "notificationTokens", tokenId)));
    await assertFails(setDoc(doc(dbOut, "users", "member-a", "notificationTokens", tokenId), {
      token: "spoofed_token_0123456789abcdef",
      platform: "web",
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(deleteDoc(doc(dbA, "users", "member-a", "notificationTokens", tokenId)));
  });

  it("enforces 1:1 WebRTC call creation, direct-conversation membership, and call history queries", async () => {
    await Promise.all([
      seedEligibleUser("call-a"),
      seedEligibleUser("call-b"),
      seedEligibleUser("call-c"),
      seedEligibleUser("call-deleting"),
    ]);
    const dbA = eligibleDb("call-a");
    const dbB = eligibleDb("call-b");
    const dbC = eligibleDb("call-c");
    const unauthDb = environment.unauthenticatedContext().firestore();

    const dmAB = directConversationId("call-a", "call-b");
    const dmADel = directConversationId("call-a", "call-deleting");
    await assertSucceeds(setDoc(doc(dbA, "conversations", dmAB), directConversation(["call-a", "call-b"], "call-a")));
    await assertSucceeds(setDoc(doc(dbA, "conversations", dmADel), directConversation(["call-a", "call-deleting"], "call-a")));
    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "conversations", "group-call-chat"), {
        ...directConversation(["call-a", "call-b", "call-c"], "call-a"),
        kind: "group",
        title: "Group",
      });
      await setDoc(doc(db, "account_deletion_jobs", "call-deleting"), { status: "pending" });
    });

    const validOffer = { type: "offer", sdp: "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\n" };
    const makeCallPayload = (overrides: Record<string, unknown> = {}) => ({
      conversationId: dmAB,
      callerId: "call-a",
      calleeId: "call-b",
      participantIds: ["call-a", "call-b"],
      callType: "video",
      status: "ringing",
      offer: validOffer,
      answer: null,
      createdAt: serverTimestamp(),
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      endReason: null,
      updatedAt: serverTimestamp(),
      ...overrides,
    });

    // Reject calls without direct conversation, to pending-deletion user, to self, or to group conversation.
    await assertFails(setDoc(doc(dbA, "calls", "call_no_dm_01"), makeCallPayload({
      conversationId: directConversationId("call-a", "call-c"),
      calleeId: "call-c",
      participantIds: ["call-a", "call-c"],
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_del_01"), makeCallPayload({
      conversationId: dmADel,
      calleeId: "call-deleting",
      participantIds: ["call-a", "call-deleting"],
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_self_01"), makeCallPayload({
      conversationId: directConversationId("call-a", "call-a"),
      calleeId: "call-a",
      participantIds: ["call-a", "call-a"],
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_group_01"), makeCallPayload({
      conversationId: "group-call-chat",
    })));

    // Reject unauthenticated, ineligible, invalid callId, impersonation, bad schemas, and bad SDP/timestamps.
    await assertFails(setDoc(doc(unauthDb, "calls", "call_unauth_01"), makeCallPayload()));
    await assertFails(setDoc(doc(eligibleDb("not-onboarded"), "calls", "call_inelig_01"), makeCallPayload({
      callerId: "not-onboarded",
      conversationId: directConversationId("not-onboarded", "call-b"),
      participantIds: ["not-onboarded", "call-b"],
    })));
    await assertFails(setDoc(doc(dbA, "calls", "short"), makeCallPayload()));
    await assertFails(setDoc(doc(dbB, "calls", "call_impersonate"), makeCallPayload()));
    await assertFails(setDoc(doc(dbA, "calls", "call_bad_order"), makeCallPayload({
      participantIds: ["call-b", "call-a"],
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_bad_type"), makeCallPayload({ callType: "screen" })));
    await assertFails(setDoc(doc(dbA, "calls", "call_bad_status"), makeCallPayload({ status: "accepted" })));
    await assertFails(setDoc(doc(dbA, "calls", "call_bad_offer_type"), makeCallPayload({
      offer: { type: "answer", sdp: validOffer.sdp },
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_short_offer"), makeCallPayload({
      offer: { type: "offer", sdp: "short" },
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_huge_offer"), makeCallPayload({
      offer: { type: "offer", sdp: "a".repeat(32769) },
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_extra_offer"), makeCallPayload({
      offer: { type: "offer", sdp: validOffer.sdp, extra: true },
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_extra_field"), makeCallPayload({ extra: "nope" })));
    await assertFails(setDoc(doc(dbA, "calls", "call_nonnull_answer"), makeCallPayload({
      answer: { type: "answer", sdp: validOffer.sdp },
    })));
    await assertFails(setDoc(doc(dbA, "calls", "call_nonzero_dur"), makeCallPayload({ durationSec: 5 })));
    await assertFails(setDoc(doc(dbA, "calls", "call_spoof_time"), makeCallPayload({
      createdAt: Timestamp.fromMillis(1),
    })));

    // Valid audio & video call creation succeeds.
    await assertSucceeds(setDoc(doc(dbA, "calls", "call_valid_01"), makeCallPayload()));
    await assertSucceeds(setDoc(doc(dbB, "calls", "call_valid_02"), makeCallPayload({
      callerId: "call-b",
      calleeId: "call-a",
      participantIds: ["call-b", "call-a"],
      callType: "audio",
    })));

    // Both participants can get existing calls; outsiders and unauthenticated users cannot probe even missing IDs.
    expect((await assertSucceeds(getDoc(doc(dbA, "calls", "call_valid_01")))).data()?.status).toBe("ringing");
    expect((await assertSucceeds(getDoc(doc(dbB, "calls", "call_valid_01")))).data()?.callType).toBe("video");
    await assertFails(getDoc(doc(dbA, "calls", "nonexistent_call_id")));
    await assertFails(getDoc(doc(dbC, "calls", "call_valid_01")));
    await assertFails(getDoc(doc(dbC, "calls", "nonexistent_call_id")));
    await assertFails(getDoc(doc(unauthDb, "calls", "call_valid_01")));

    // Participant queries with participantIds array-contains and bounded limit succeed (including createdAt desc index shape).
    const historyQueryA = query(
      collection(dbA, "calls"),
      where("participantIds", "array-contains", "call-a"),
      orderBy("createdAt", "desc"),
      limit(50),
    );
    const simpleQueryB = query(
      collection(dbB, "calls"),
      where("participantIds", "array-contains", "call-b"),
      limit(20),
    );
    expect((await assertSucceeds(getDocs(historyQueryA))).size).toBe(2);
    expect((await assertSucceeds(getDocs(simpleQueryB))).size).toBe(2);

    // Unfiltered, cross-user, missing-limit, or over-limit queries are denied.
    await assertFails(getDocs(query(collection(dbA, "calls"), limit(10))));
    await assertFails(getDocs(query(collection(dbC, "calls"), where("participantIds", "array-contains", "call-a"), limit(10))));
    await assertFails(getDocs(query(collection(dbA, "calls"), where("participantIds", "array-contains", "call-a"))));
    await assertFails(getDocs(query(collection(dbA, "calls"), where("participantIds", "array-contains", "call-a"), limit(51))));
  });

  it("enforces 1:1 WebRTC call state transitions, ICE restarts, and terminal immutability", async () => {
    await Promise.all([
      seedEligibleUser("tr-caller"),
      seedEligibleUser("tr-callee"),
      seedEligibleUser("tr-outsider"),
    ]);
    const callerDb = eligibleDb("tr-caller");
    const calleeDb = eligibleDb("tr-callee");
    const outsiderDb = eligibleDb("tr-outsider");

    const dmId = directConversationId("tr-caller", "tr-callee");
    await assertSucceeds(setDoc(doc(callerDb, "conversations", dmId), directConversation(["tr-caller", "tr-callee"], "tr-caller")));

    const offer1 = { type: "offer", sdp: "v=0\r\no=- 111 2 IN IP4 127.0.0.1\r\ns=offer1\r\n" };
    const offer2 = { type: "offer", sdp: "v=0\r\no=- 222 2 IN IP4 127.0.0.1\r\ns=offer2\r\n" };
    const answer1 = { type: "answer", sdp: "v=0\r\no=- 333 2 IN IP4 127.0.0.1\r\ns=answer1\r\n" };
    const answer2 = { type: "answer", sdp: "v=0\r\no=- 444 2 IN IP4 127.0.0.1\r\ns=answer2\r\n" };

    const createRingingCall = async (callId: string) => {
      await assertSucceeds(setDoc(doc(callerDb, "calls", callId), {
        conversationId: dmId,
        callerId: "tr-caller",
        calleeId: "tr-callee",
        participantIds: ["tr-caller", "tr-callee"],
        callType: "video",
        status: "ringing",
        offer: offer1,
        answer: null,
        createdAt: serverTimestamp(),
        answeredAt: null,
        endedAt: null,
        durationSec: 0,
        endReason: null,
        updatedAt: serverTimestamp(),
      }));
    };

    // 1. Accept -> ICE restart renegotiation -> End lifecycle.
    await createRingingCall("call_accept_end");
    const callRefCaller = doc(callerDb, "calls", "call_accept_end");
    const callRefCallee = doc(calleeDb, "calls", "call_accept_end");

    // Denied transitions while ringing: caller self-accept, callee cancel/miss, ringing->ended, ringing->ringing, outsider update.
    await assertFails(updateDoc(callRefCaller, {
      status: "accepted",
      answer: answer1,
      answeredAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCallee, {
      status: "cancelled",
      endedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCallee, {
      status: "missed",
      endedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      status: "ended",
      endedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      offer: offer2,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(outsiderDb, "calls", "call_accept_end"), {
      status: "failed",
      endedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));

    // Callee accept must include valid answer SDP and answeredAt == request.time, and cannot mutate offer or immutable fields.
    await assertFails(updateDoc(callRefCallee, {
      status: "accepted",
      answer: null,
      answeredAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCallee, {
      status: "accepted",
      offer: offer2,
      answer: answer1,
      answeredAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCallee, {
      status: "accepted",
      answer: answer1,
      answeredAt: serverTimestamp(),
      callType: "audio",
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(callRefCallee, {
      status: "accepted",
      answer: answer1,
      answeredAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));

    // Accepted ICE restart: caller updates offer & clears answer, then callee sets new answer.
    await assertFails(updateDoc(callRefCaller, {
      offer: offer2,
      answer: null,
      answeredAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      offer: { type: "offer", sdp: "x".repeat(32769) },
      answer: null,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      offer: offer2,
      answer: null,
      durationSec: 10,
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(callRefCaller, {
      offer: offer2,
      answer: null,
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(callRefCallee, {
      answer: answer2,
      updatedAt: serverTimestamp(),
    }));

    // Ending accepted call: reject negative/float/excessive duration, long endReason, or SDP tampering; allow valid end.
    await assertFails(updateDoc(callRefCaller, {
      status: "ended",
      endedAt: serverTimestamp(),
      durationSec: -1,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      status: "ended",
      endedAt: serverTimestamp(),
      durationSec: 86401,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      status: "ended",
      endedAt: serverTimestamp(),
      durationSec: 12.5,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      status: "ended",
      endedAt: serverTimestamp(),
      durationSec: 42,
      endReason: "r".repeat(49),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callRefCaller, {
      status: "ended",
      offer: offer1,
      endedAt: serverTimestamp(),
      durationSec: 42,
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(callRefCaller, {
      status: "ended",
      endedAt: serverTimestamp(),
      durationSec: 42,
      endReason: "hangup",
      updatedAt: serverTimestamp(),
    }));

    // Terminal state is frozen and deletion is denied.
    await assertFails(updateDoc(callRefCallee, {
      status: "failed",
      endedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(callRefCaller));
    await assertFails(deleteDoc(callRefCallee));

    // 2. Reject, cancel, miss, and ringing->failed transitions.
    await createRingingCall("call_reject_01");
    await assertFails(updateDoc(doc(callerDb, "calls", "call_reject_01"), {
      status: "rejected",
      endedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(doc(calleeDb, "calls", "call_reject_01"), {
      status: "rejected",
      endedAt: serverTimestamp(),
      endReason: "rejected",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(calleeDb, "calls", "call_reject_01"), {
      status: "accepted",
      answer: answer1,
      answeredAt: serverTimestamp(),
      endedAt: null,
      updatedAt: serverTimestamp(),
    }));

    await createRingingCall("call_cancel_01");
    await assertSucceeds(updateDoc(doc(callerDb, "calls", "call_cancel_01"), {
      status: "cancelled",
      endedAt: serverTimestamp(),
      endReason: "caller_cancelled",
      updatedAt: serverTimestamp(),
    }));

    await createRingingCall("call_miss_01");
    await assertSucceeds(updateDoc(doc(callerDb, "calls", "call_miss_01"), {
      status: "missed",
      endedAt: serverTimestamp(),
      endReason: "no_answer",
      updatedAt: serverTimestamp(),
    }));

    await createRingingCall("call_fail_ring");
    await assertFails(updateDoc(doc(calleeDb, "calls", "call_fail_ring"), {
      status: "failed",
      endedAt: serverTimestamp(),
      durationSec: 1,
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(updateDoc(doc(calleeDb, "calls", "call_fail_ring"), {
      status: "failed",
      endedAt: serverTimestamp(),
      endReason: "permission_denied",
      updatedAt: serverTimestamp(),
    }));
  });

  it("enforces 1:1 WebRTC ICE candidate subcollections for callers and callees", async () => {
    await Promise.all([
      seedEligibleUser("ice-caller"),
      seedEligibleUser("ice-callee"),
      seedEligibleUser("ice-outsider"),
    ]);
    const callerDb = eligibleDb("ice-caller");
    const calleeDb = eligibleDb("ice-callee");
    const outsiderDb = eligibleDb("ice-outsider");

    const dmId = directConversationId("ice-caller", "ice-callee");
    await assertSucceeds(setDoc(doc(callerDb, "conversations", dmId), directConversation(["ice-caller", "ice-callee"], "ice-caller")));

    const offer = { type: "offer", sdp: "v=0\r\no=- 101 2 IN IP4 127.0.0.1\r\ns=ice\r\n" };
    const answer = { type: "answer", sdp: "v=0\r\no=- 202 2 IN IP4 127.0.0.1\r\ns=ice\r\n" };
    const callId = "call_ice_01";
    await assertSucceeds(setDoc(doc(callerDb, "calls", callId), {
      conversationId: dmId,
      callerId: "ice-caller",
      calleeId: "ice-callee",
      participantIds: ["ice-caller", "ice-callee"],
      callType: "audio",
      status: "ringing",
      offer,
      answer: null,
      createdAt: serverTimestamp(),
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      endReason: null,
      updatedAt: serverTimestamp(),
    }));

    // Orphaned subcollection access when parent call does not exist must fail.
    await assertFails(setDoc(doc(callerDb, "calls", "missing_call_01", "callerCandidates", "cand_0001"), {
      senderId: "ice-caller",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      createdAt: serverTimestamp(),
    }));
    await assertFails(getDocs(query(collection(callerDb, "calls", "missing_call_01", "callerCandidates"), limit(10))));

    // Caller writes to callerCandidates; callee writes to calleeCandidates; cross-writes and outsider writes fail.
    const callerCandRef = doc(callerDb, "calls", callId, "callerCandidates", "cand_caller_01");
    const calleeCandRef = doc(calleeDb, "calls", callId, "calleeCandidates", "cand_callee_01");
    await assertSucceeds(setDoc(callerCandRef, {
      senderId: "ice-caller",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag123",
      createdAt: serverTimestamp(),
    }));
    await assertSucceeds(setDoc(calleeCandRef, {
      senderId: "ice-callee",
      candidate: "candidate:2 1 UDP 2122260223 198.51.100.2 54322 typ srflx",
      sdpMid: null,
      sdpMLineIndex: 0,
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(callerDb, "calls", callId, "calleeCandidates", "cand_wrong_01"), {
      senderId: "ice-caller",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(calleeDb, "calls", callId, "callerCandidates", "cand_wrong_02"), {
      senderId: "ice-callee",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(outsiderDb, "calls", callId, "callerCandidates", "cand_out_01"), {
      senderId: "ice-outsider",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      createdAt: serverTimestamp(),
    }));

    // Candidate field and ID validation.
    await assertFails(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "short"), {
      senderId: "ice-caller",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "cand_bad_sender"), {
      senderId: "ice-callee",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "cand_empty"), {
      senderId: "ice-caller",
      candidate: "",
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "cand_huge"), {
      senderId: "ice-caller",
      candidate: "c".repeat(2049),
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "cand_bad_mline"), {
      senderId: "ice-caller",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      sdpMLineIndex: 33,
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "cand_extra"), {
      senderId: "ice-caller",
      candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host",
      extra: true,
      createdAt: serverTimestamp(),
    }));

    // Both participants can get and list candidates up to limit 100; outsiders and unbounded lists are denied.
    expect((await assertSucceeds(getDoc(doc(calleeDb, "calls", callId, "callerCandidates", "cand_caller_01")))).data()?.senderId).toBe("ice-caller");
    expect((await assertSucceeds(getDocs(query(collection(calleeDb, "calls", callId, "callerCandidates"), limit(100))))).size).toBe(1);
    expect((await assertSucceeds(getDocs(query(collection(callerDb, "calls", callId, "calleeCandidates"), limit(100))))).size).toBe(1);
    await assertFails(getDocs(collection(calleeDb, "calls", callId, "callerCandidates")));
    await assertFails(getDocs(query(collection(calleeDb, "calls", callId, "callerCandidates"), limit(101))));
    await assertFails(getDoc(doc(outsiderDb, "calls", callId, "callerCandidates", "cand_caller_01")));
    await assertFails(getDocs(query(collection(outsiderDb, "calls", callId, "callerCandidates"), limit(10))));

    // Candidates remain creatable while accepted, immutable once created, and blocked once call ends.
    await assertSucceeds(updateDoc(doc(calleeDb, "calls", callId), {
      status: "accepted",
      answer,
      answeredAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "cand_caller_02"), {
      senderId: "ice-caller",
      candidate: "candidate:3 1 UDP 2122260223 192.0.2.1 54323 typ host",
      createdAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(callerCandRef, { candidate: "mutated" }));
    await assertFails(deleteDoc(callerCandRef));
    await assertFails(deleteDoc(calleeCandRef));

    await assertSucceeds(updateDoc(doc(callerDb, "calls", callId), {
      status: "ended",
      endedAt: serverTimestamp(),
      durationSec: 5,
      endReason: "hangup",
      updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(callerDb, "calls", callId, "callerCandidates", "cand_after_end"), {
      senderId: "ice-caller",
      candidate: "candidate:4 1 UDP 2122260223 192.0.2.1 54324 typ host",
      createdAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(calleeDb, "calls", callId, "calleeCandidates", "cand_after_end"), {
      senderId: "ice-callee",
      candidate: "candidate:4 1 UDP 2122260223 198.51.100.2 54325 typ host",
      createdAt: serverTimestamp(),
    }));
  });

  it("restricts mediaMessages to eligible members, isolates deviceDeliveries by UID, and locks Worker-only collections", async () => {
    await Promise.all([
      seedEligibleUser("alice1"),
      seedEligibleUser("bob2"),
      seedEligibleUser("eve3"),
    ]);

    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      const now = Timestamp.now();
      await setDoc(doc(db, "conversations", "conv_media_1"), {
        kind: "direct",
        title: "",
        memberIds: ["alice1", "bob2"],
        createdBy: "alice1",
        createdAt: now,
        updatedAt: now,
        lastMessageText: "",
        lastMessageId: null,
        lastMessageSenderId: "",
        lastMessageAt: null,
        disappearingAfterSeconds: 0,
      });
      await setDoc(doc(db, "conversations/conv_media_1/mediaMessages", "med_1"), {
        mediaId: "med_1",
        conversationId: "conv_media_1",
        senderId: "alice1",
        mediaCategory: "image",
        status: "available",
        pendingDeviceCount: 1,
        createdAt: now,
        expiresAt: now,
      });
      await setDoc(doc(db, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:dev_bob_1"), {
        uid: "bob2",
        deviceId: "dev_bob_1",
        status: "pending",
        wrappedKey: { keyVersion: 1, wrappedFekB64: "secret-for-bob" },
        createdAt: now,
      });
      await setDoc(doc(db, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "alice1:dev_alice_2"), {
        uid: "alice1",
        deviceId: "dev_alice_2",
        status: "pending",
        wrappedKey: { keyVersion: 1, wrappedFekB64: "secret-for-alice" },
        createdAt: now,
      });
      await setDoc(doc(db, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:__recovery__"), {
        uid: "bob2",
        deviceId: "__recovery__",
        status: "standby",
        isRecoveryTarget: true,
        wrappedKey: { keyVersion: 1, wrappedFekB64: "recovery-for-bob" },
        createdAt: now,
      });
      await setDoc(doc(db, "users/bob2/devices", "dev_bob_1"), {
        deviceId: "dev_bob_1",
        uid: "bob2",
        status: "active",
      });
      await setDoc(doc(db, "users/bob2/mediaRecovery", "current"), { uid: "bob2", keyVersion: 1 });
      await setDoc(doc(db, "users/bob2/mediaChallenges", "chl_1"), { uid: "bob2", used: false });
      await setDoc(doc(db, "media_internal_state", "conv_media_1:med_1"), { b2ObjectKey: "tmp/conv_media_1/med_1.bin" });
      await setDoc(doc(db, "media_target_handles", "tgt_abc"), { uid: "bob2", deviceId: "dev_bob_1" });
      await setDoc(doc(db, "media_expiry_queue", "conv_media_1:med_1"), { mediaId: "med_1" });
      await setDoc(doc(db, "media_upload_timeouts", "conv_media_1:med_1"), { mediaId: "med_1" });
      await setDoc(doc(db, "media_purge_jobs", "conv_media_1:med_1"), { mediaId: "med_1" });
      await setDoc(doc(db, "media_dead_letter", "dl_1"), { mediaId: "med_1" });
      await setDoc(doc(db, "media_cron_checkpoints", "maintenance"), { updatedAt: now });
      await setDoc(doc(db, "account_deletion_jobs", "deleted99"), { status: "pending" });
    });

    const alice = eligibleDb("alice1");
    const bob = eligibleDb("bob2");
    const eve = eligibleDb("eve3");
    const unauth = environment.unauthenticatedContext().firestore();

    // 1. mediaMessages readable by members (including ordered limit(100) query), denied to non-members and unauthenticated, immutable by all clients
    await assertSucceeds(getDoc(doc(alice, "conversations/conv_media_1/mediaMessages", "med_1")));
    await assertSucceeds(getDoc(doc(bob, "conversations/conv_media_1/mediaMessages", "med_1")));
    await assertSucceeds(getDocs(query(collection(bob, "conversations/conv_media_1/mediaMessages"), limit(50))));
    await assertSucceeds(
      getDocs(query(collection(bob, "conversations/conv_media_1/mediaMessages"), orderBy("createdAt", "desc"), limit(100))),
    );
    await assertFails(getDocs(query(collection(bob, "conversations/conv_media_1/mediaMessages"), limit(101))));
    await assertFails(getDoc(doc(eve, "conversations/conv_media_1/mediaMessages", "med_1")));
    await assertFails(getDoc(doc(unauth, "conversations/conv_media_1/mediaMessages", "med_1")));
    await assertFails(setDoc(doc(alice, "conversations/conv_media_1/mediaMessages", "med_2"), { mediaId: "med_2" }));
    await assertFails(updateDoc(doc(alice, "conversations/conv_media_1/mediaMessages", "med_1"), { status: "purged" }));
    await assertFails(deleteDoc(doc(alice, "conversations/conv_media_1/mediaMessages", "med_1")));

    // 2. Clients cannot spoof lastMedia on conversation documents
    await assertFails(
      updateDoc(doc(alice, "conversations", "conv_media_1"), {
        lastMedia: { mediaId: "med_1", senderId: "alice1" },
        updatedAt: Timestamp.now(),
      }),
    );

    // 3. deviceDeliveries strictly isolated per UID (cannot read or probe peer deliveries!)
    await assertSucceeds(getDoc(doc(bob, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:dev_bob_1")));
    await assertFails(getDoc(doc(alice, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:dev_bob_1")));
    await assertSucceeds(getDoc(doc(bob, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:__recovery__")));
    await assertFails(getDoc(doc(alice, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:__recovery__")));
    await assertFails(getDoc(doc(alice, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:missing_dev")));
    const missingOwnDelivery = await assertSucceeds(
      getDoc(doc(bob, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:missing_dev")),
    );
    expect(missingOwnDelivery.exists()).toBe(false);
    await assertSucceeds(
      getDocs(
        query(
          collection(bob, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries"),
          where("uid", "==", "bob2"),
          limit(50),
        ),
      ),
    );
    await assertFails(
      getDocs(query(collection(alice, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries"), limit(50))),
    );
    await assertFails(
      updateDoc(doc(bob, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:dev_bob_1"), { status: "acked" }),
    );

    // 4. Collection-group query on deviceDeliveries allowed only for own uid with bounded limit
    await assertSucceeds(
      getDocs(
        query(
          collectionGroup(bob, "deviceDeliveries"),
          where("uid", "==", "bob2"),
          limit(50),
        ),
      ),
    );
    await assertFails(
      getDocs(
        query(
          collectionGroup(bob, "deviceDeliveries"),
          where("uid", "==", "bob2"),
          limit(101),
        ),
      ),
    );
    await assertFails(
      getDocs(
        query(
          collectionGroup(alice, "deviceDeliveries"),
          where("uid", "==", "bob2"),
          limit(50),
        ),
      ),
    );
    await assertFails(getDoc(doc(bob, "conversations/conv_media_1/mediaMessages/med_1/deviceDeliveries", "bob2:dev_bob_1")).then(() =>
      getDocs(collectionGroup(bob, "deviceDeliveries")),
    ));

    // 5. User device, recovery, and challenge records
    await assertSucceeds(getDoc(doc(bob, "users/bob2/devices", "dev_bob_1")));
    await assertSucceeds(getDocs(query(collection(bob, "users/bob2/devices"), limit(20))));
    await assertFails(getDocs(query(collection(bob, "users/bob2/devices"), limit(51))));
    await assertFails(getDoc(doc(alice, "users/bob2/devices", "dev_bob_1")));
    await assertFails(setDoc(doc(bob, "users/bob2/devices", "dev_spoof"), { status: "active" }));

    await assertSucceeds(getDoc(doc(bob, "users/bob2/mediaRecovery", "current")));
    await assertFails(getDoc(doc(bob, "users/bob2/mediaRecovery", "other")));
    await assertFails(getDocs(query(collection(bob, "users/bob2/mediaRecovery"), limit(10))));
    await assertFails(getDoc(doc(alice, "users/bob2/mediaRecovery", "current")));
    await assertFails(getDoc(doc(bob, "users/bob2/mediaChallenges", "chl_1")));

    // 6. All internal Worker-only collections remain completely denied to clients
    for (const [col, id] of [
      ["media_internal_state", "conv_media_1:med_1"],
      ["media_target_handles", "tgt_abc"],
      ["media_expiry_queue", "conv_media_1:med_1"],
      ["media_upload_timeouts", "conv_media_1:med_1"],
      ["media_purge_jobs", "conv_media_1:med_1"],
      ["media_dead_letter", "dl_1"],
      ["media_cron_checkpoints", "maintenance"],
      ["account_deletion_jobs", "deleted99"],
    ]) {
      await assertFails(getDoc(doc(alice, col, id)));
      await assertFails(setDoc(doc(alice, col, "injected"), { x: 1 }));
    }
  });
});
