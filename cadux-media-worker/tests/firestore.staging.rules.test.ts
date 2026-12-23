import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import {
  Timestamp,
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";

const projectId = "demo-cadux-staging";
const authTime = 1_700_000_000;
const policyVersion = "terms-draft-1";
const policyHash = "7be090b99578b97bcbe2acecea7d318be81def50677e111eaedb47bdd88d9aaa";
let env: RulesTestEnvironment;

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId,
    firestore: { rules: await readFile("firestore.staging.rules", "utf8") },
  });
});

beforeEach(async () => env.clearFirestore());
afterAll(async () => env.cleanup());

async function seedEligibleUser(uid: string): Promise<void> {
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "user_private", uid), {
      userId: uid,
      dateOfBirth: Timestamp.fromDate(new Date(Date.UTC(1992, 0, 1))),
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
      username: uid.toLowerCase(),
      profileAvatar: "🙂",
      accountStatus: "active",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  });
}

function userDb(uid: string) {
  return env.authenticatedContext(uid, { auth_time: authTime }).firestore();
}

describe("cadux-media staging Firestore security rules", () => {
  it("restricts mediaMessages to eligible members, isolates deviceDeliveries by UID, and locks Worker-only collections", async () => {
    await seedEligibleUser("alice1");
    await seedEligibleUser("bob2");
    await seedEligibleUser("eve3");

    await env.withSecurityRulesDisabled(async (context) => {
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

    const alice = userDb("alice1");
    const bob = userDb("bob2");
    const eve = userDb("eve3");

    // 1. mediaMessages readable by members, denied to non-members, immutable by all clients
    await assertSucceeds(getDoc(doc(alice, "conversations/conv_media_1/mediaMessages", "med_1")));
    await assertSucceeds(getDoc(doc(bob, "conversations/conv_media_1/mediaMessages", "med_1")));
    await assertSucceeds(getDocs(query(collection(bob, "conversations/conv_media_1/mediaMessages"), limit(50))));
    await assertFails(getDoc(doc(eve, "conversations/conv_media_1/mediaMessages", "med_1")));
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

    // 4. Collection-group query on deviceDeliveries allowed only for own uid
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
          collectionGroup(alice, "deviceDeliveries"),
          where("uid", "==", "bob2"),
          limit(50),
        ),
      ),
    );

    // 5. User device, recovery, and challenge records
    await assertSucceeds(getDoc(doc(bob, "users/bob2/devices", "dev_bob_1")));
    await assertSucceeds(getDocs(query(collection(bob, "users/bob2/devices"), limit(20))));
    await assertFails(getDoc(doc(alice, "users/bob2/devices", "dev_bob_1")));
    await assertFails(setDoc(doc(bob, "users/bob2/devices", "dev_spoof"), { status: "active" }));

    await assertSucceeds(getDoc(doc(bob, "users/bob2/mediaRecovery", "current")));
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
