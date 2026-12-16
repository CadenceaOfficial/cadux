import { expect, test, type Page } from "@playwright/test";

const FIRESTORE_EMULATOR_BASE = "http://127.0.0.1:8080/v1/projects/demo-cadux-22a5d/databases/(default)/documents";

async function onboardGoogleEmulatorAccount(page: Page, displayName: string, username: string) {
  const email = `cadux-msg-${crypto.randomUUID()}@example.test`;
  await page.goto("/app/login");
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const popup = await popupPromise;
  await popup.waitForLoadState("load");
  const addAccount = popup.getByRole("button", { name: "Add new account" });
  const emailInput = popup.locator("#email-input");
  await expect(addAccount).toBeVisible();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await addAccount.click();
    try {
      await expect(emailInput).toBeVisible({ timeout: 5000 });
      break;
    } catch (error) {
      if (attempt === 2 || !(await addAccount.isVisible().catch(() => false))) throw error;
    }
  }
  await emailInput.fill(email);
  await popup.locator("#display-name-input").fill(displayName);
  await popup.getByRole("button", { name: /Sign in with Google.com/ }).last().click();

  await expect(page).toHaveURL(/\/app\/onboarding$/);
  await expect(page.getByRole("heading", { name: "Set up your account." })).toBeVisible();
  await page.getByLabel("Display name").fill(displayName);
  await page.getByLabel("Your username").fill(username);
  await expect(page.getByText("Username available.")).toBeVisible();
  await page.getByLabel("Date of birth").fill("1994-03-14");
  await page.getByLabel("I confirm that I am at least 18 years old.").check();
  await page.getByLabel(/I have read and agree to the Cadux/).check();
  const continueButton = page.getByRole("button", { name: "Continue to Cadux" });
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
  await expect(page).toHaveURL(/\/app\/chat$/);
  return { email, username };
}

async function seedEarlierMessagesViaEmulatorRest(conversationId: string, senderUid: string, count: number) {
  const baseMs = Date.now() - 3_600_000;
  // Seed documents whose IDs sort BEFORE "m_..." ("0000_early_000" ..) so any unordered limit(100) query
  // would drop subsequent new messages — proving orderBy(createdAt desc) fixes the >100-message drop bug.
  const writes = Array.from({ length: count }, (_, index) => {
    const id = `0000_early_${String(index).padStart(3, "0")}`;
    const timestamp = new Date(baseMs + index * 1000).toISOString();
    return {
      update: {
        name: `projects/demo-cadux-22a5d/databases/(default)/documents/conversations/${conversationId}/messages/${id}`,
        fields: {
          senderId: { stringValue: senderUid },
          text: { stringValue: `Historical seed #${index}` },
          createdAt: { timestampValue: timestamp },
          neverExpires: { booleanValue: true },
          expiresAt: { nullValue: null },
        },
      },
    };
  });

  const response = await fetch(`${FIRESTORE_EMULATOR_BASE}:commit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer owner",
    },
    body: JSON.stringify({ writes }),
  });
  if (!response.ok) {
    throw new Error(`Failed seeding messages via emulator REST API: ${response.status} ${await response.text()}`);
  }
}

async function pointConversationPreviewAt(
  conversationId: string,
  messageId: string,
  text: string,
  senderId: string,
) {
  const timestamp = new Date().toISOString();
  const response = await fetch(`${FIRESTORE_EMULATOR_BASE}:commit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer owner",
    },
    body: JSON.stringify({
      writes: [{
        update: {
          name: `projects/demo-cadux-22a5d/databases/(default)/documents/conversations/${conversationId}`,
          fields: {
            lastMessageText: { stringValue: text },
            lastMessageId: { stringValue: messageId },
            lastMessageSenderId: { stringValue: senderId },
            lastMessageAt: { timestampValue: timestamp },
            updatedAt: { timestampValue: timestamp },
          },
        },
        updateMask: {
          fieldPaths: ["lastMessageText", "lastMessageId", "lastMessageSenderId", "lastMessageAt", "updatedAt"],
        },
      }],
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to update emulator conversation preview: ${response.status} ${await response.text()}`);
  }
}

async function listFirestoreConversationMessages(conversationId: string): Promise<Array<{ id: string; text: string }>> {
  const results: Array<{ id: string; text: string }> = [];
  let pageToken = "";
  while (true) {
    const url = `${FIRESTORE_EMULATOR_BASE}/conversations/${encodeURIComponent(conversationId)}/messages?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const response = await fetch(url, {
      headers: { Authorization: "Bearer owner" },
    });
    if (!response.ok) throw new Error(`Failed listing messages: ${response.status}`);
    const json = (await response.json()) as {
      documents?: Array<{ name: string; fields?: { text?: { stringValue?: string } } }>;
      nextPageToken?: string;
    };
    for (const doc of json.documents ?? []) {
      const id = doc.name.split("/").pop() ?? "";
      results.push({ id, text: doc.fields?.text?.stringValue ?? "" });
    }
    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }
  return results;
}

test("delivers bidirectional bursts past 100 messages, keeps state across navigation/switches/mobile, and recovers offline retries without duplicates", async ({ browser }) => {
  test.setTimeout(180_000);
  const contextA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const contextB = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const contextC = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const pageC = await contextC.newPage();

  const runtimeErrors: string[] = [];
  let offlineExpected = false;
  for (const [label, page] of [["A", pageA], ["B", pageB], ["C", pageC]] as const) {
    page.on("pageerror", (error) => runtimeErrors.push(`${label}:pageerror:${error.message}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (text.includes("Could not reach Cloud Firestore backend")
        || text.includes("WebChannelConnection RPC 'Listen' stream")
        || (offlineExpected && (
          text.includes("ERR_INTERNET_DISCONNECTED")
          || text.includes("Failed to load resource: net::")
        ))) {
        return;
      }
      runtimeErrors.push(`${label}:console:${text}`);
    });
  }

  try {
    const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 6);
    await onboardGoogleEmulatorAccount(pageA, "Sender Alpha", `alpha${suffix}`);
    await onboardGoogleEmulatorAccount(pageB, "Receiver Beta", `beta${suffix}`);
    await onboardGoogleEmulatorAccount(pageC, "Peer Gamma", `gamma${suffix}`);

    // A creates a second DM with Gamma first so we can verify conversation switching.
    await pageA.locator(".conversation-create > summary").click();
    await pageA.getByLabel("Start one-to-one").fill(`@gamma${suffix}`);
    await pageA.getByRole("button", { name: "Start chat" }).click();
    await expect(pageA).toHaveURL(/\/app\/chat\/dm_/);
    const secondConvId = pageA.url().split("/app/chat/")[1].split("?")[0];

    // A starts DM with Beta.
    await pageA.locator(".conversation-create > summary").click();
    await pageA.getByLabel("Start one-to-one").fill(`@beta${suffix}`);
    await pageA.getByRole("button", { name: "Start chat" }).click();
    await expect(pageA).toHaveURL(new RegExp(`/app/chat/(?!${secondConvId})dm_`));
    const conversationId = pageA.url().split("/app/chat/")[1].split("?")[0];

    // Capture A's UID cleanly via conversation doc from emulator REST so seeded docs share membership.
    const convDocRes = await fetch(`${FIRESTORE_EMULATOR_BASE}/conversations/${encodeURIComponent(conversationId)}`, {
      headers: { Authorization: "Bearer owner" },
    });
    const convDoc = (await convDocRes.json()) as { fields: { createdBy: { stringValue: string } } };
    const alphaUid = convDoc.fields.createdBy.stringValue;

    // Seed 115 older permanent messages whose IDs sort BEFORE every new "m_..." message ID.
    await seedEarlierMessagesViaEmulatorRest(conversationId, alphaUid, 115);

    // Reload A and open the thread on mobile viewport B (already inside conversation).
    await pageA.reload();
    await expect(pageA.locator(".message-list .message-bubble")).toHaveCount(100);
    await pageB.goto(`/app/chat/${conversationId}`);
    await expect(pageB.locator(".message-list .message-bubble")).toHaveCount(100);

    // Reproduce preview/history divergence: the conversation points at a real
    // message outside the bounded 100-message history query. The chat must read
    // that document by ID rather than render the preview text as a message.
    await pointConversationPreviewAt(conversationId, "0000_early_000", "Historical seed #0", alphaUid);
    await expect(pageA.locator(".message-list .message-bubble-text").getByText("Historical seed #0")).toHaveCount(1);
    await expect(pageB.locator(".message-list .message-bubble-text").getByText("Historical seed #0")).toHaveCount(1);

    // 1. Rapid consecutive burst from A (6 messages including emojis).
    const composerA = pageA.getByRole("textbox", { name: "Message..." });
    const burstA = [
      "Burst A1 after 115",
      "Burst A2 emoji 🎉🚀",
      "Burst A3 quick send",
      "Burst A4 fourth",
      "Burst A5 fifth",
      "Burst A6 final",
    ];
    for (const msg of burstA) {
      await composerA.fill(msg);
      await composerA.press("Enter");
    }

    for (const msg of burstA) {
      await expect(pageA.locator(".message-list").getByText(msg)).toHaveCount(1);
      await expect(pageB.locator(".message-list").getByText(msg)).toHaveCount(1);
    }
    await expect(pageA.locator(".conversation-item.is-active .conversation-item-preview")).toHaveText("Burst A6 final");

    const longText = "L".repeat(4000);
    await composerA.fill(longText);
    await composerA.press("Enter");
    await expect(pageA.locator(".message-list .message-bubble-text").filter({ hasText: longText })).toHaveCount(1);
    await expect(pageB.locator(".message-list .message-bubble-text").filter({ hasText: longText })).toHaveCount(1);

    // 2. Send a message on A and immediately navigate away to Settings (SPA unmount), then return via Cadux rail link.
    await composerA.fill("Quick nav away message");
    await composerA.press("Enter");
    await pageA.getByRole("button", { name: "Open account menu" }).click();
    await pageA.getByRole("menuitem", { name: "Settings" }).click();
    await expect(pageA).toHaveURL(/\/app\/settings$/);
    await pageA.getByRole("link", { name: "Cadux messages" }).click();
    await pageA.locator(`a.conversation-item[href="/app/chat/${conversationId}"]`).click();
    await expect(pageA.locator(".message-list").getByText("Quick nav away message")).toHaveCount(1);
    await expect(pageB.locator(".message-list").getByText("Quick nav away message")).toHaveCount(1);

    // 3. Switch conversations via SPA sidebar links (Beta -> Gamma -> back to Beta) and confirm no message leaks or drops.
    await pageA.locator(`a.conversation-item[href="/app/chat/${secondConvId}"]`).click();
    await expect(pageA).toHaveURL(new RegExp(`/app/chat/${secondConvId}$`));
    await expect(pageA.locator(".message-list").getByText("Quick nav away message")).toHaveCount(0);
    await pageA.locator(`a.conversation-item[href="/app/chat/${conversationId}"]`).click();
    await expect(pageA).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
    await expect(pageA.locator(".message-list").getByText("Quick nav away message")).toHaveCount(1);

    // 4. Bidirectional reply burst from B (mobile) while A is inside the conversation.
    const composerB = pageB.getByRole("textbox", { name: "Message..." });
    const burstB = ["Reply B1 received", "Reply B2 confirmed ✅", "Reply B3 ordered"];
    for (const msg of burstB) {
      await composerB.fill(msg);
      await composerB.press("Enter");
    }
    for (const msg of burstB) {
      await expect(pageB.locator(".message-list").getByText(msg)).toHaveCount(1);
      await expect(pageA.locator(".message-list").getByText(msg)).toHaveCount(1);
    }
    await expect(pageA.locator(".conversation-item.is-active .conversation-item-preview")).toHaveText("Reply B3 ordered");

    // Refresh A after sending/receiving messages and verify window & sidebar remain synchronized.
    await pageA.reload();
    await expect(pageA.locator(".message-list").getByText("Reply B3 ordered")).toHaveCount(1);
    await expect(pageA.locator(".conversation-item.is-active .conversation-item-preview")).toHaveText("Reply B3 ordered");

    // 5. Temporary network disconnect on A: attempt send while offline.
    offlineExpected = true;
    await contextA.setOffline(true);
    await composerA.fill("Offline resilient msg 777");
    await composerA.press("Enter");

    // A shows failed bubble + Retry, sidebar preview does NOT fake delivery, B does NOT see it.
    await expect(pageA.locator(".message-list").getByText("Offline resilient msg 777")).toHaveCount(1);
    await expect(pageA.locator(".message-outbox-failed").getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(pageA.locator(".conversation-item.is-active .conversation-item-preview")).toHaveText("Reply B3 ordered");
    await expect(pageB.locator(".message-list").getByText("Offline resilient msg 777")).toHaveCount(0);

    // Navigate to Settings (unmounts ChatPage) and back while still offline — failed outbox survives.
    await pageA.getByRole("button", { name: "Open account menu" }).click();
    await pageA.getByRole("menuitem", { name: "Settings" }).click();
    await expect(pageA).toHaveURL(/\/app\/settings$/);
    await pageA.getByRole("link", { name: "Cadux messages" }).click();
    await pageA.locator(`a.conversation-item[href="/app/chat/${conversationId}"]`).click();
    await expect(pageA.locator(".message-list").getByText("Offline resilient msg 777")).toHaveCount(1);
    await expect(pageA.locator(".message-outbox-failed").getByRole("button", { name: "Retry" })).toBeVisible();

    // Reconnect A, full-refresh pageA (testing localStorage persistence across reload), then click Retry.
    await contextA.setOffline(false);
    offlineExpected = false;
    await pageA.reload();
    await expect(pageA.locator(".message-list").getByText("Offline resilient msg 777")).toHaveCount(1);
    await pageA.locator(".message-outbox-failed").getByRole("button", { name: "Retry" }).click();

    await expect(pageA.locator(".message-outbox-failed")).toHaveCount(0);
    await expect(pageA.locator(".message-list").getByText("Offline resilient msg 777")).toHaveCount(1);
    await expect(pageB.locator(".message-list").getByText("Offline resilient msg 777")).toHaveCount(1);
    await expect(pageA.locator(".conversation-item.is-active .conversation-item-preview")).toHaveText("Offline resilient msg 777");

    // 6. Keep the recipient offline while the sender commits, then verify its listener
    // catches up on reconnect and survives restarting both clients.
    offlineExpected = true;
    await contextA.setOffline(true);
    await composerB.fill("Recipient offline delivery 888");
    await composerB.press("Enter");
    await expect(pageB.locator(".message-list").getByText("Recipient offline delivery 888")).toHaveCount(1);
    await expect(pageA.locator(".message-list").getByText("Recipient offline delivery 888")).toHaveCount(0);
    await contextA.setOffline(false);
    offlineExpected = false;
    await expect(pageA.locator(".message-list").getByText("Recipient offline delivery 888")).toHaveCount(1);
    await pageA.reload();
    await pageB.reload();
    await expect(pageA.locator(".message-list").getByText("Recipient offline delivery 888")).toHaveCount(1);
    await expect(pageB.locator(".message-list").getByText("Recipient offline delivery 888")).toHaveCount(1);

    // Verify mobile sidebar preview consistency too when navigating back to conversation list.
    await pageB.getByRole("button", { name: "Back to conversations" }).click();
    await expect(pageB.locator(".conversation-item-preview").first()).toHaveText("Recipient offline delivery 888");

    // Verify Firestore persisted every sent message exactly once.
    const allStored = await listFirestoreConversationMessages(conversationId);
    expect(allStored).toHaveLength(128);
    for (const expectedText of [...burstA, longText, "Quick nav away message", ...burstB, "Offline resilient msg 777", "Recipient offline delivery 888"]) {
      const matches = allStored.filter((item) => item.text === expectedText);
      expect(matches).toHaveLength(1);
    }

    expect(runtimeErrors).toEqual([]);
  } finally {
    await contextA.close();
    await contextB.close();
    await contextC.close();
  }
});
