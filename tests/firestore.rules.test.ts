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
    await assertSucceeds(setDoc(noteRef, {
      id: "note-owner",
      userId: "note-owner",
      text: "a".repeat(120),
      color: "terracotta",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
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

  it("shares notes with DM peers in both UID directions while denying strangers and listing", async () => {
    await Promise.all([
      seedEligibleUser("dm-alpha"),
      seedEligibleUser("dm-zeta"),
      seedEligibleUser("dm-silent"),
      seedEligibleUser("stranger"),
    ]);
    const dbAlpha = eligibleDb("dm-alpha");
    const dbZeta = eligibleDb("dm-zeta");
    const dbStranger = eligibleDb("stranger");

    const dmIdAlphaZeta = directConversationId("dm-alpha", "dm-zeta");
    const dmIdAlphaSilent = directConversationId("dm-alpha", "dm-silent");
    await assertSucceeds(setDoc(doc(dbAlpha, "conversations", dmIdAlphaZeta), directConversation(["dm-alpha", "dm-zeta"], "dm-alpha")));
    await assertSucceeds(setDoc(doc(dbAlpha, "conversations", dmIdAlphaSilent), directConversation(["dm-alpha", "dm-silent"], "dm-alpha")));

    await assertSucceeds(setDoc(doc(dbAlpha, "notes", "dm-alpha"), {
      id: "dm-alpha", userId: "dm-alpha", text: "Alpha note", color: "sage",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(setDoc(doc(dbZeta, "notes", "dm-zeta"), {
      id: "dm-zeta", userId: "dm-zeta", text: "Zeta note", color: "cobalt",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));

    // Both UID orderings (viewer < author and viewer > author) resolve the same dm_ hash.
    expect((await assertSucceeds(getDoc(doc(dbAlpha, "notes", "dm-zeta")))).data()?.text).toBe("Zeta note");
    expect((await assertSucceeds(getDoc(doc(dbZeta, "notes", "dm-alpha")))).data()?.text).toBe("Alpha note");

    // A connected DM peer with no published note returns an empty snapshot instead of permission-denied.
    expect((await assertSucceeds(getDoc(doc(dbAlpha, "notes", "dm-silent")))).exists()).toBe(false);

    // Non-DM peers cannot read existing or non-existent notes (no existence oracle leak) or list /notes.
    await assertFails(getDoc(doc(dbStranger, "notes", "dm-alpha")));
    await assertFails(getDoc(doc(dbStranger, "notes", "dm-silent")));
    await assertFails(getDoc(doc(dbStranger, "notes", "nonexistent-user")));
    await assertFails(getDocs(collection(dbAlpha, "notes")));
    await assertFails(getDocs(collection(dbStranger, "notes")));
  });

  it("enforces verified group connections for notes and collectionGroup queries", async () => {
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

    await assertSucceeds(setDoc(doc(authorDb, "notes", "group-author"), {
      id: "group-author", userId: "group-author", text: "Group note", color: "plum",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));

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

    // Before the connection doc exists, group-only peer cannot read the note or probe the missing connection doc.
    await assertFails(getDoc(doc(peerDb, "notes", "group-author")));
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

    // Stranger cannot read connection docs, read the author's note, or run unfiltered / cross-user collectionGroup queries.
    await assertFails(getDoc(doc(strangerDb, "notes", "group-author", "connections", "group-peer")));
    await assertFails(getDoc(doc(strangerDb, "notes", "group-author", "connections", "stranger")));
    await assertFails(getDoc(doc(strangerDb, "notes", "group-author")));
    await assertFails(getDocs(collectionGroup(strangerDb, "connections")));
    await assertFails(getDocs(query(collectionGroup(strangerDb, "connections"), where("viewerId", "==", "group-peer"))));

    // Removing group-peer from the shared group immediately revokes note and connection access.
    await environment.withSecurityRulesDisabled(async (context) => {
      await updateDoc(doc(context.firestore(), "conversations", "notes-group-2"), {
        memberIds: ["group-author", "group-other"],
      });
    });
    await assertFails(getDoc(doc(peerDb, "notes", "group-author")));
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
});
