import { readFile } from "node:fs/promises";
import { beforeAll, beforeEach, afterAll, describe, it } from "vitest";
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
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
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  });
}

function eligibleDb(uid: string) {
  return environment.authenticatedContext(uid, { auth_time: authTime }).firestore();
}

async function submitOnboarding(uid: string, birthDate: string): Promise<void> {
  const db = eligibleDb(uid);
  const acceptanceId = `${uid}_terms_${policyVersion}`;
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
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, "user_settings", uid), {
    theme: "dark",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  await batch.commit();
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

  it("allows an eligible one-time onboarding batch with immutable Terms acceptance", async () => {
    await assertSucceeds(submitOnboarding("new-adult", "1990-01-01"));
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
});
