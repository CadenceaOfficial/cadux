import { expect, test } from "@playwright/test";

async function clickEmulatorPopupAccount(popup: import("@playwright/test").Page, email: string) {
  await popup.waitForLoadState("load");
  await popup.getByText(email, { exact: true }).click();
}

async function createGoogleEmulatorAccount(page: import("@playwright/test").Page, displayName: string) {
  const email = `cadux-e2e-${crypto.randomUUID()}@example.test`;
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
  await popup.locator("#email-input").fill(email);
  await popup.locator("#display-name-input").fill(displayName);
  await popup.getByRole("button", { name: /Sign in with Google.com/ }).last().click();
  return email;
}

async function finishAdultOnboarding(page: import("@playwright/test").Page, displayName: string) {
  await expect(page.getByRole("heading", { name: "Set up your account." })).toBeVisible();
  await page.getByLabel("Display name").fill(displayName);
  const username = `adult${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
  await page.getByLabel("Your username").fill(username);
  await expect(page.getByText("Username available.")).toBeVisible();
  await page.getByLabel("Date of birth").fill("1990-01-01");

  const continueButton = page.getByRole("button", { name: "Continue to Cadux" });
  await expect(continueButton).toBeDisabled();
  await page.getByLabel("I confirm that I am at least 18 years old.").check();
  await expect(continueButton).toBeDisabled();
  await page.getByLabel(/I have read and agree to the Cadux/).check();
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
  return username;
}

test("Google emulator sign-in completes onboarding, preserves refresh, and opens chat", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });

  await page.goto("/app/login");
  const accountEmail = await createGoogleEmulatorAccount(page, "Cadux Test Adult");
  const accountUsername = await finishAdultOnboarding(page, "Cadux Test Adult");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await expect(page.getByText("Your conversations will appear here.")).toBeVisible();
  await expect(page.locator(".app-rail").getByRole("link", { name: "Settings" })).toHaveCount(0);
  await expect(page.locator(".app-rail").getByRole("button", { name: /switch to (?:light|dark) theme/i })).toHaveCount(0);
  await expect(page.locator(".conversation-sidebar-user").getByRole("link", { name: "Settings" })).toHaveCount(0);
  await expect(page.locator(".conversation-sidebar-user").getByRole("button", { name: /switch to (?:light|dark) theme/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Open account menu" }).click();
  await expect(page.locator(".account-menu-popover").getByRole("button", { name: /switch to (?:light|dark) theme/i })).toHaveCount(0);

  // Second independent account starts a chat with the first by username.
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/app\/login$/);
  const secondEmail = await createGoogleEmulatorAccount(page, "Cadux Second Adult");
  const secondUsername = await finishAdultOnboarding(page, "Cadux Second Adult");
  await expect(page).toHaveURL(/\/app\/chat$/);

  const createConversation = page.locator(".conversation-create");
  const createToggle = createConversation.locator("summary");
  const sidebarBounds = await page.locator(".conversation-sidebar").boundingBox();
  const toggleBounds = await createToggle.boundingBox();
  expect(sidebarBounds).not.toBeNull();
  expect(toggleBounds).not.toBeNull();
  expect(toggleBounds!.x + toggleBounds!.width).toBeLessThanOrEqual(sidebarBounds!.x + sidebarBounds!.width - 13);
  await expect(createConversation.getByRole("button", { name: "Close new conversation" })).toBeHidden();
  await expect(createToggle).toHaveAttribute("data-tooltip", "New conversation");
  await createToggle.hover();
  await expect.poll(() => createToggle.evaluate((element) => getComputedStyle(element, "::after").content)).toBe('"New conversation"');
  await createToggle.click();
  const closeNewConversation = createConversation.getByRole("button", { name: "Close new conversation" });
  await expect(closeNewConversation).toBeVisible();
  await expect(closeNewConversation.locator("use")).toHaveAttribute("href", /#i-minus$/);
  const createPanelBounds = await createConversation.locator(".conversation-create-panel").boundingBox();
  expect(createPanelBounds).not.toBeNull();
  expect(createPanelBounds!.x).toBeGreaterThanOrEqual(sidebarBounds!.x);
  expect(createPanelBounds!.x + createPanelBounds!.width).toBeLessThanOrEqual(sidebarBounds!.x + sidebarBounds!.width);
  const directInput = page.getByLabel("Start one-to-one");
  await directInput.fill("draftcandidate");
  await closeNewConversation.click();
  await expect(createConversation).not.toHaveAttribute("open");
  await expect(createConversation.getByRole("button", { name: "Close new conversation" })).toBeHidden();
  await createToggle.click();
  await expect(directInput).toHaveValue("draftcandidate");
  await directInput.fill(secondUsername);
  await expect(page.getByTestId("direct-username-status")).toHaveText("You cannot start a chat with yourself.");
  await page.getByRole("button", { name: "Start chat" }).click();
  await expect(page.getByRole("alert")).toHaveText("You cannot start a chat with yourself.");
  await directInput.fill("nosuchuser999");
  await expect(page.getByTestId("direct-username-status")).toHaveText("Username not found.");
  await page.getByRole("button", { name: "Start chat" }).click();
  await expect(page.getByRole("alert")).toHaveText("Username not found. That user is not registered with Cadux.");
  await directInput.fill(accountUsername.toUpperCase());
  await expect(page.getByTestId("direct-username-status")).toHaveText("User found. You can start a conversation.");
  await page.getByRole("button", { name: "Start chat" }).click();
  await expect(page).toHaveURL(/\/app\/chat\/dm_[a-f0-9]{64}$/);
  const conversationId = page.url().split("/").pop();
  await expect(page.locator(".app-topbar")).toHaveCount(0);
  await expect(page.locator(".public-route-header, .site-header")).toHaveCount(0);
  for (const promoLabel of ["About", "Features", "Security", "FAQ", "Download", "Contact", "Open Web App"]) {
    await expect(page.getByRole("link", { name: promoLabel, exact: true })).toHaveCount(0);
  }
  const directConversationItem = page.locator(".conversation-item").first();
  await expect(directConversationItem).toBeVisible();
  await expect(directConversationItem).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".chat-header h1")).toHaveText(`@${accountUsername}`);
  await expect(page.getByRole("textbox", { name: "Message..." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  // On desktop (>= 1200px), the 4th column Details sidebar is inline; clicking
  // Conversation details toggles it and nicknames remain private to this account.
  const desktopDetails = page.locator(".chat-details");
  await expect(desktopDetails).toBeVisible();
  await desktopDetails.getByPlaceholder("Use their Cadux name").fill("My Best Friend 💚");
  await desktopDetails.getByRole("button", { name: "Save", exact: true }).click();
  await expect(desktopDetails.getByRole("status")).toHaveText("Nickname saved.");
  await page.getByRole("button", { name: "Conversation details" }).click();
  await expect(desktopDetails).toHaveCount(0);
  await page.getByRole("button", { name: "Conversation details" }).click();
  await expect(desktopDetails).toBeVisible();
  await expect(page.locator(".chat-header h1")).toHaveText("My Best Friend 💚");
  await expect(directConversationItem).toContainText("My Best Friend 💚");

  const composer = page.getByRole("textbox", { name: "Message..." });
  const sendButton = page.getByRole("button", { name: "Send message" });
  const longMessage = "scroll-check ".repeat(150);
  await composer.fill(longMessage);
  await expect(sendButton).toBeEnabled();
  await sendButton.click();
  await expect(page.locator(".message-bubble").filter({ hasText: "scroll-check" })).toBeVisible();
  await expect.poll(() => page.locator(".message-list").evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop)).toBeLessThanOrEqual(2);
  for (const text of ["Hey!", "How are you?", "Hello from the second account"]) {
    await composer.fill(text);
    await expect(sendButton).toBeEnabled();
    await sendButton.click();
    await expect(page.locator(".message-bubble").filter({ hasText: text })).toBeVisible();
    await expect(composer).toHaveValue("");
  }
  await expect(page.locator(".message-row.is-own .message-meta")).toHaveCount(1);

  await page.locator(".message-bubble").filter({ hasText: "Hey!" }).click({ button: "right" });
  const messageMenu = page.getByRole("menu", { name: "Message actions" });
  await messageMenu.getByRole("menuitem", { name: "Copy" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Hey!");
  await page.locator(".message-bubble").filter({ hasText: "How are you?" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete from me" }).click();
  await expect(page.locator(".message-bubble").filter({ hasText: "How are you?" })).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".chat-header h1")).toHaveText("My Best Friend 💚");
  await expect(page.locator(".message-bubble").filter({ hasText: "How are you?" })).toHaveCount(0);
  await expect(page.locator(".message-bubble").filter({ hasText: "Hey!" })).toBeVisible();
  await page.locator(".message-bubble").filter({ hasText: "Hello from the second account" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete from me" }).click();
  await expect(directConversationItem).toContainText("Message removed");
  await page.reload();
  await expect(page.locator(".message-bubble").filter({ hasText: "Hello from the second account" })).toHaveCount(0);
  await expect(directConversationItem).toContainText("Message removed");

  await composer.fill("Delete for everyone");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".message-row:not(.is-outbox) .message-bubble").filter({ hasText: "Delete for everyone" })).toBeVisible();
  await page.locator(".message-row:not(.is-outbox) .message-bubble").filter({ hasText: "Delete for everyone" }).click({ button: "right" });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("menuitem", { name: "Delete for everyone" }).click();
  await expect(page.locator(".message-bubble").filter({ hasText: "Delete for everyone" })).toHaveCount(0);
  await composer.fill("Unread message for the other account");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".message-row:not(.is-outbox) .message-bubble").filter({ hasText: "Unread message for the other account" })).toBeVisible();

  // Verify the direct route is rebuilt from Firestore after a hard reload,
  // including the sidebar entry, participant header, history, and composer.
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
  await expect(page.locator(".conversation-item").filter({ hasText: "My Best Friend 💚" })).toBeVisible();
  await expect(page.locator(".chat-header h1")).toHaveText("My Best Friend 💚");
  await expect(page.locator(".message-bubble").filter({ hasText: "Hello from the second account" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message..." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();

  // Repeated Start Chat clicks land on the same deterministic conversation.
  await page.goto("/app/chat");
  await expect(page.locator(".conversation-item")).toHaveCount(1);
  await page.locator(".conversation-create summary").click();
  await page.getByLabel("Start one-to-one").fill(accountUsername);
  await page.getByRole("button", { name: "Start chat" }).click();
  await expect(page).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
  await page.goto("/app/chat");
  await expect(page.locator(".conversation-item")).toHaveCount(1);
  await page.goto("/app/chat");

  // The first account sees the same conversation and message.
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/app\/login$/);
  const backPopupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const backPopup = await backPopupPromise;
  await clickEmulatorPopupAccount(backPopup, accountEmail);
  await expect(page).toHaveURL(/\/app\/chat$/);
  const unreadConversation = page.locator(".conversation-item").filter({ hasText: `@${secondUsername}` });
  await expect(unreadConversation.locator(".conversation-unread-dot")).toBeVisible();
  await unreadConversation.click();
  await expect(page).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
  await expect(unreadConversation.locator(".conversation-unread-dot")).toHaveCount(0);
  await page.goto("/app/chat");
  const readConversation = page.locator(".conversation-item").filter({ hasText: `@${secondUsername}` });
  await expect(readConversation.locator(".conversation-unread-dot")).toHaveCount(0);
  await page.reload();
  await expect(readConversation.locator(".conversation-unread-dot")).toHaveCount(0);
  await readConversation.click();
  await expect(page).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
  await expect(page.locator(".message-bubble").filter({ hasText: "Unread message for the other account" })).toBeVisible();
  await expect(page.locator(".message-bubble").filter({ hasText: "How are you?" })).toBeVisible();
  await expect(page.locator(".chat-header h1")).toHaveText(`@${secondUsername}`);
  const incomingBubble = page.locator(".message-row:not(.is-own) .message-bubble").filter({ hasText: "Unread message for the other account" });
  const originalTheme = await page.locator("html").getAttribute("data-theme");
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await expect(incomingBubble).toHaveCSS("background-color", "rgb(227, 83, 54)");
    await incomingBubble.hover();
    await expect(incomingBubble).toHaveCSS("background-color", "rgb(227, 83, 54)");
    await incomingBubble.focus();
    await expect(incomingBubble).toHaveCSS("background-color", "rgb(227, 83, 54)");
    await page.mouse.down();
    await expect(incomingBubble).toHaveCSS("background-color", "rgb(227, 83, 54)");
    await page.mouse.up();
  }
  await page.evaluate((value) => {
    if (value) document.documentElement.dataset.theme = value;
    else delete document.documentElement.dataset.theme;
  }, originalTheme);
  await page.locator(".message-bubble").filter({ hasText: "Unread message for the other account" }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Delete for everyone" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("textbox", { name: "Message..." })).toBeVisible();
  await page.locator(".message-composer textarea").fill("Reply from the first account");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator(".message-bubble").filter({ hasText: "Reply from the first account" })).toBeVisible();
  const replyRow = page.locator(".message-row.is-own").filter({ hasText: "Reply from the first account" });
  const outgoingBubble = replyRow.locator(".message-bubble");
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await expect(outgoingBubble).toHaveCSS("background-color", "rgb(82, 23, 11)");
    await outgoingBubble.hover();
    await expect(outgoingBubble).toHaveCSS("background-color", "rgb(82, 23, 11)");
    await outgoingBubble.focus();
    await expect(outgoingBubble).toHaveCSS("background-color", "rgb(82, 23, 11)");
    await page.mouse.down();
    await expect(outgoingBubble).toHaveCSS("background-color", "rgb(82, 23, 11)");
    await page.mouse.up();
  }
  await page.evaluate((value) => {
    if (value) document.documentElement.dataset.theme = value;
    else delete document.documentElement.dataset.theme;
  }, originalTheme);
  await expect(replyRow.locator(".msg-lines")).toHaveAttribute("aria-label", "Sent");
  await expect(replyRow.locator(".msg-line-bar")).toHaveCount(1);
  await expect(page.locator(".message-composer textarea")).toHaveValue("");
  await expect(page.locator(".inline-error")).toHaveCount(0);
  const accountAReplyConversation = page.locator(".conversation-item").filter({ hasText: `@${secondUsername}` });
  await expect(accountAReplyConversation).toContainText("Reply from the first account");

  await page.goto("/app/chat");
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/app\/login$/);
  const secondPopupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const secondPopup = await secondPopupPromise;
  await clickEmulatorPopupAccount(secondPopup, secondEmail);
  await expect(page).toHaveURL(/\/app\/chat$/);
  const unreadReply = page.locator(".conversation-item").filter({ hasText: "My Best Friend 💚" });
  await expect(unreadReply.locator(".conversation-unread-dot")).toBeVisible();
  await unreadReply.click();
  await expect(page).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
  await expect(page.locator(".conversation-item").filter({ hasText: "My Best Friend 💚" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message..." })).toBeVisible();
  await expect(page.locator(".message-bubble").filter({ hasText: "Hello from the second account" })).toHaveCount(0);
  await expect(page.locator(".message-bubble").filter({ hasText: "Reply from the first account" })).toBeVisible();
  await page.goto("/app/chat");
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/app\/login$/);
  const firstAgainPopupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const firstAgainPopup = await firstAgainPopupPromise;
  await clickEmulatorPopupAccount(firstAgainPopup, accountEmail);
  await expect(page).toHaveURL(/\/app\/chat$/);
  await page.locator(".conversation-item").filter({ hasText: `@${secondUsername}` }).click();
  await expect(page).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
  await expect(page.locator(".message-bubble").filter({ hasText: "Reply from the first account" })).toBeVisible();
  const seenReplyRow = page.locator(".message-row.is-own").filter({ hasText: "Reply from the first account" });
  await expect(seenReplyRow.locator(".msg-lines")).toHaveAttribute("aria-label", "Seen");
  await expect(seenReplyRow.locator(".msg-line-bar")).toHaveCount(2);

  // A separate synthetic account sends into a live Account A session. Verify
  // the view follows incoming updates at the bottom, but stays put in history.
  let scrollPeerUsername = "";
  const peerContext = await browser.newContext({ baseURL: "http://127.0.0.1:4175", viewport: { width: 1280, height: 800 } });
  try {
    const peer = await peerContext.newPage();
    await peer.goto("/app/login");
    await createGoogleEmulatorAccount(peer, "Cadux Scroll Peer");
    scrollPeerUsername = await finishAdultOnboarding(peer, "Cadux Scroll Peer");
    await peer.locator(".conversation-create summary").click();
    const peerUsernameInput = peer.getByLabel("Start one-to-one");
    await peerUsernameInput.fill(accountUsername);
    await expect(peer.getByTestId("direct-username-status")).toHaveText("User found. You can start a conversation.");
    await peer.getByRole("button", { name: "Start chat" }).click();
    await expect(peer).toHaveURL(/\/app\/chat\/dm_[a-f0-9]{64}$/);
    const peerComposer = peer.getByRole("textbox", { name: "Message..." });
    await peerComposer.fill("peer-history ".repeat(150));
    await peer.getByRole("button", { name: "Send message" }).click();
    await expect(peer.locator(".message-bubble").filter({ hasText: "peer-history" })).toBeVisible();

    const peerConversation = page.locator(".conversation-item").filter({ hasText: `@${scrollPeerUsername}` });
    await expect(peerConversation).toBeVisible();
    await peerConversation.click();
    await expect(page).toHaveURL(/\/app\/chat\/dm_[a-f0-9]{64}$/);
    await expect(page.locator(".message-bubble").filter({ hasText: "peer-history" })).toBeVisible();
    const liveMessageList = page.locator(".message-list");
    await expect.poll(() => liveMessageList.evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop)).toBeLessThanOrEqual(2);

    await peerComposer.fill("Incoming while at the bottom");
    await peer.getByRole("button", { name: "Send message" }).click();
    await expect(page.locator(".message-bubble").filter({ hasText: "Incoming while at the bottom" })).toBeVisible();
    await expect.poll(() => liveMessageList.evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop)).toBeLessThanOrEqual(2);

    await liveMessageList.hover();
    await page.mouse.wheel(0, -2000);
    await expect.poll(() => liveMessageList.evaluate((list) => list.scrollTop)).toBe(0);
    await peerComposer.fill("Incoming while reading history");
    await peer.getByRole("button", { name: "Send message" }).click();
    await expect(page.locator(".message-bubble").filter({ hasText: "Incoming while reading history" })).toBeVisible();
    await expect.poll(() => liveMessageList.evaluate((list) => list.scrollTop)).toBe(0);

    // Real-time in-app notification arrives while browsing Settings without refreshing,
    // and clicking the notification banner navigates back to that conversation.
    await page.goto("/app/settings");
    await expect(page).toHaveURL(/\/app\/settings$/);
    await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
    await peerComposer.fill("Urgent real-time ping!");
    await peer.getByRole("button", { name: "Send message" }).click();
    const notifToast = page.locator(".cadux-notif-toast").filter({ hasText: "Urgent real-time ping!" });
    await expect(notifToast).toBeVisible({ timeout: 15_000 });
    await notifToast.locator(".cadux-notif-toast-main").click();
    await expect(page).toHaveURL(new RegExp(`/app/chat/dm_[a-f0-9]{64}$`));
    await expect(page.locator(".message-bubble").filter({ hasText: "Urgent real-time ping!" })).toBeVisible();

    // Context menu Reply, continuous composer focus across sends, and expanded Unicode EmojiPicker
    await page.locator(".message-bubble").filter({ hasText: "Urgent real-time ping!" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Reply" }).click();
    await expect(page.getByRole("region", { name: "Reply preview" })).toContainText("Urgent real-time ping!");
    const mainComposer = page.getByRole("textbox", { name: "Message..." });
    await expect(mainComposer).toBeFocused();
    await page.getByRole("button", { name: "Add an emoji" }).click();
    const emojiDialog = page.getByRole("dialog", { name: "Choose an emoji" });
    await expect(emojiDialog).toBeVisible();
    await emojiDialog.getByRole("searchbox", { name: "Search emojis" }).fill("rocket");
    await emojiDialog.getByRole("button", { name: "Insert rocket" }).click();
    await expect(mainComposer).toBeFocused();
    await mainComposer.type(" On my way");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(mainComposer).toHaveValue("");
    await expect(mainComposer).toBeFocused();
    const sentQuotedReply = page.locator(".message-row.is-own").filter({ hasText: "On my way" });
    await expect(sentQuotedReply).toContainText("Urgent real-time ping!");
    await expect(peer.locator(".message-bubble").filter({ hasText: "On my way" })).toContainText("Urgent real-time ping!");

    // Clicking a quoted reply scrolls/highlights original message without runtime errors
    await sentQuotedReply.locator(".message-reply-quote").click();
    await expect(page.locator(".message-row.is-highlighted")).toContainText("Urgent real-time ping!");

    // Cadux Notes: create with custom color, receive live update on connected peer, edit, view, and delete.
    await page.getByRole("button", { name: "Add your Cadux note" }).click();
    const noteDialog = page.getByRole("dialog", { name: "Share a note" });
    await expect(noteDialog).toBeVisible();
    await noteDialog.getByLabel("Message").fill("Good morning from Cadux!");
    await noteDialog.getByRole("radio", { name: "Terracotta" }).click();
    await expect(noteDialog.getByLabel("Note preview")).toContainText("Good morning from Cadux!");
    await noteDialog.getByRole("button", { name: "Share note" }).click();
    await expect(noteDialog).toBeHidden();
    await expect(page.locator(".cadux-notes-strip")).toContainText("Good morning from Cadux!");

    const peerNotesStrip = peer.locator(".cadux-notes-strip");
    await expect(peerNotesStrip).toContainText("Good morning from Cadux!");
    expect(
      await peerNotesStrip.locator(".note-cloud", { hasText: "Good morning from Cadux!" }).evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe("rgb(138, 60, 41)");

    await peer.getByRole("button", { name: /Good morning from Cadux!/ }).click();
    const noteViewer = peer.getByRole("dialog");
    await expect(noteViewer).toContainText("Good morning from Cadux!");
    await noteViewer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(noteViewer).toBeHidden();

    await page.getByRole("button", { name: /Your note: Good morning from Cadux!/ }).click();
    const editNoteDialog = page.getByRole("dialog", { name: "Edit your note" });
    await editNoteDialog.getByLabel("Message").fill("Updated Cadux note!");
    await editNoteDialog.getByRole("radio", { name: "Sage" }).click();
    await editNoteDialog.getByRole("button", { name: "Save note" }).click();
    await expect(editNoteDialog).toBeHidden();
    await expect(peerNotesStrip).toContainText("Updated Cadux note!");
    expect(
      await peerNotesStrip.locator(".note-cloud", { hasText: "Updated Cadux note!" }).evaluate((el) => getComputedStyle(el).backgroundColor),
    ).toBe("rgb(44, 79, 69)");

    await page.getByRole("button", { name: /Your note: Updated Cadux note!/ }).click();
    await page.getByRole("dialog", { name: "Edit your note" }).getByRole("button", { name: "Delete note" }).click();
    await expect(page.locator(".cadux-notes-strip")).not.toContainText("Updated Cadux note!");
    await expect(peerNotesStrip).not.toContainText("Updated Cadux note!");

    // Keep an active note on the scroll peer to verify an unrelated user cannot read it later.
    await peer.getByRole("button", { name: "Add your Cadux note" }).click();
    const peerNoteDialog = peer.getByRole("dialog", { name: "Share a note" });
    await peerNoteDialog.getByLabel("Message").fill("Peer private note");
    await peerNoteDialog.getByRole("radio", { name: "Slate Blue" }).click();
    await peerNoteDialog.getByRole("button", { name: "Share note" }).click();
    await expect(peerNoteDialog).toBeHidden();
    await expect(page.locator(".cadux-notes-strip")).toContainText("Peer private note");

    const peerConversationRow = peer.locator(".conversation-item").filter({ hasText: `@${accountUsername}` });
    await peerConversationRow.click({ button: "right" });
    await peer.getByRole("menuitem", { name: "Lock Chat" }).click();
    const createLockDialog = peer.getByRole("dialog", { name: "Set a chat password" });
    await createLockDialog.getByLabel("Chat password").fill("Peer web lock pass");
    await createLockDialog.getByLabel("Confirm password").fill("Peer web lock pass");
    await createLockDialog.getByRole("button", { name: "Set password" }).click();
    await expect(peer.getByRole("heading", { name: "Chat locked" })).toBeVisible();
    await expect(page.locator(".chat-header h1")).toHaveText(`@${scrollPeerUsername}`);

    await peer.goto("/app/chat");
    const lockedPeerChat = peer.locator(".locked-chat-item");
    await expect(lockedPeerChat).toBeVisible();
    await expect(lockedPeerChat).not.toContainText("Urgent real-time ping!");
    await lockedPeerChat.click();
    let unlockDialog = peer.getByRole("dialog", { name: "Unlock chat" });
    await expect(unlockDialog).toBeVisible();
    await unlockDialog.getByLabel("Chat password").fill("incorrect password");
    await unlockDialog.getByRole("button", { name: "Unlock chat" }).click();
    await expect(unlockDialog.getByRole("alert")).toContainText(/incorrect chat password/i);
    await unlockDialog.getByLabel("Chat password").fill("Peer web lock pass");
    await unlockDialog.getByRole("button", { name: "Unlock chat" }).click();
    await expect(peer.getByRole("heading", { name: "Chat locked" })).not.toBeVisible();

    await peer.goto("/app/chat");
    await peer.locator(".locked-chat-item").click();
    unlockDialog = peer.getByRole("dialog", { name: "Unlock chat" });
    await expect(unlockDialog).toBeVisible();
    await unlockDialog.getByLabel("Chat password").fill("Peer web lock pass");
    await unlockDialog.getByRole("button", { name: "Unlock chat" }).click();
    await expect(peer.locator(".message-row.is-own .message-bubble").filter({ hasText: "Urgent real-time ping!" })).toBeVisible();

    await peer.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(peer.getByRole("heading", { name: "Chat locked" })).toBeVisible();
    await peer.goto("/app/settings");
    await expect(peer.getByRole("heading", { name: "Notifications" })).toBeVisible();

    const secretWhileLocked = "Private message while chat is locked";
    await page.locator(".message-composer textarea").fill(secretWhileLocked);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.locator(".message-bubble").filter({ hasText: secretWhileLocked })).toBeVisible();
    await peer.waitForTimeout(1000);
    await expect(peer.locator(".cadux-notif-toast").filter({ hasText: secretWhileLocked })).toHaveCount(0);

    await peer.goto("/app/chat");
    const lockedPeerChatAfterMessage = peer.locator(".locked-chat-item");
    await expect(lockedPeerChatAfterMessage).toBeVisible();
    await expect(lockedPeerChatAfterMessage).not.toContainText(secretWhileLocked);
    await lockedPeerChatAfterMessage.click();
    unlockDialog = peer.getByRole("dialog", { name: "Unlock chat" });
    await unlockDialog.getByLabel("Chat password").fill("Peer web lock pass");
    await unlockDialog.getByRole("button", { name: "Unlock chat" }).click();
    await expect(peer.locator(".message-bubble").filter({ hasText: secretWhileLocked })).toBeVisible();
  } finally {
    await peerContext.close();
  }

  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole("button", { name: "Conversation details" }).click();
  const mobileDetails = page.locator(".details-overlay");
  await expect(mobileDetails).toBeVisible();
  const mobileDetailsBounds = await mobileDetails.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });
  expect(mobileDetailsBounds).toEqual({ left: 0, top: 0, width: 320, height: 568 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await expect(page.getByRole("textbox", { name: "Message..." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Back to conversations" }).click();
  await expect(page.getByRole("heading", { name: "Messages" })).toBeVisible();
  await page.locator(".conversation-item").filter({ hasText: `@${secondUsername}` }).click();
  await expect(page).toHaveURL(new RegExp(`/app/chat/${conversationId}$`));
  await page.setViewportSize({ width: 390, height: 844 });
  const receivedBubble = page.locator(".message-bubble").filter({ hasText: "Unread message for the other account" });
  await receivedBubble.dispatchEvent("touchstart");
  const touchMenu = page.getByRole("menu", { name: "Message actions" });
  await expect(touchMenu).toBeVisible({ timeout: 2500 });
  const menuBounds = await touchMenu.boundingBox();
  expect(menuBounds).not.toBeNull();
  expect(menuBounds!.x).toBeGreaterThanOrEqual(0);
  expect(menuBounds!.y).toBeGreaterThanOrEqual(0);
  expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");
  await receivedBubble.dispatchEvent("touchend");
  await page.getByRole("button", { name: "Add an emoji" }).click();
  const mobileEmojiBounds = await page.getByRole("dialog", { name: "Choose an emoji" }).boundingBox();
  expect(mobileEmojiBounds).not.toBeNull();
  expect(mobileEmojiBounds!.x).toBeGreaterThanOrEqual(0);
  expect(mobileEmojiBounds!.x + mobileEmojiBounds!.width).toBeLessThanOrEqual(390 + 0.5);
  await page.keyboard.press("Escape");

  // Ensure the thread is taller than even a 1080p desktop viewport so scroll
  // containment can be verified at every desktop and mobile size.
  const scrollListCheck = page.locator(".message-list");
  await expect(scrollListCheck).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  const fillerComposer = page.getByRole("textbox", { name: "Message..." });
  for (let i = 1; i <= 14; i += 1) {
    await fillerComposer.fill(`Scroll lock check line ${i}\nAdditional line for vertical height`);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.locator(".message-bubble").filter({ hasText: `Scroll lock check line ${i}` })).toBeVisible();
  }

  for (const size of [
    { width: 320, height: 568 }, { width: 360, height: 800 }, { width: 375, height: 812 },
    { width: 390, height: 844 }, { width: 390, height: 420 }, { width: 430, height: 932 },
    { width: 667, height: 375 }, { width: 768, height: 1024 },
    { width: 1024, height: 1366 }, { width: 1280, height: 800 }, { width: 1366, height: 768 },
    { width: 1440, height: 900 }, { width: 1600, height: 900 }, { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(size);
    await expect(page.getByRole("textbox", { name: "Message..." })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `DM overflow at ${size.width}px`).toBeLessThanOrEqual(size.width);

    const headerBefore = await page.locator(".chat-header").boundingBox();
    const listBefore = await page.locator(".message-list").boundingBox();
    const composerBefore = await page.locator(".message-composer").boundingBox();
    expect(headerBefore).not.toBeNull();
    expect(listBefore).not.toBeNull();
    expect(composerBefore).not.toBeNull();
    expect(headerBefore!.y).toBeGreaterThanOrEqual(0);
    expect(listBefore!.y).toBeGreaterThanOrEqual(headerBefore!.y + headerBefore!.height - 1);
    expect(listBefore!.y + listBefore!.height).toBeLessThanOrEqual(composerBefore!.y + 1);
    expect(composerBefore!.y + composerBefore!.height).toBeLessThanOrEqual(size.height + 1);

    const scrollMetrics = await page.locator(".message-list").evaluate((list) => {
      const maxScroll = list.scrollHeight - list.clientHeight;
      list.scrollTop = 0;
      const topScroll = list.scrollTop;
      list.scrollTop = maxScroll;
      return { maxScroll, topScroll, bottomScroll: list.scrollTop, windowScrollY: window.scrollY };
    });
    expect(scrollMetrics.maxScroll, `message list should scroll at ${size.width}x${size.height}`).toBeGreaterThan(20);
    expect(scrollMetrics.topScroll).toBe(0);
    expect(scrollMetrics.windowScrollY).toBe(0);

    await page.locator(".message-list").evaluate((list) => { list.scrollTop = 0; });
    const headerAtTop = await page.locator(".chat-header").boundingBox();
    const composerAtTop = await page.locator(".message-composer").boundingBox();
    expect(headerAtTop!.y).toBeCloseTo(headerBefore!.y, 1);
    expect(composerAtTop!.y).toBeCloseTo(composerBefore!.y, 1);
    await expect(page.locator(".composer-attach")).toBeVisible();
    await expect(page.locator(".composer-smile")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();

    if (size.width <= 768) {
      const composerBounds = await page.locator(".message-composer").boundingBox();
      const textareaBounds = await page.getByRole("textbox", { name: "Message..." }).boundingBox();
      const sendBounds = await page.getByRole("button", { name: "Send message" }).boundingBox();
      expect(composerBounds).not.toBeNull();
      expect(textareaBounds).not.toBeNull();
      expect(sendBounds).not.toBeNull();
      expect(textareaBounds!.x).toBeGreaterThanOrEqual(12);
      expect(sendBounds!.x + sendBounds!.width).toBeLessThanOrEqual(size.width - 12);
      expect(textareaBounds!.x + textareaBounds!.width).toBeLessThanOrEqual(sendBounds!.x);
      expect(composerBounds!.y + composerBounds!.height).toBeLessThanOrEqual(size.height + 1);
    }
    if (size.width >= 1200) {
      const columns = await page.evaluate(() => {
        const rail = document.querySelector(".app-rail")!.getBoundingClientRect();
        const sidebar = document.querySelector(".conversation-sidebar")!.getBoundingClientRect();
        const thread = document.querySelector(".chat-thread")!.getBoundingClientRect();
        const details = document.querySelector(".chat-details")!.getBoundingClientRect();
        return { rail, sidebar, thread, details };
      });
      expect(columns.rail.right).toBeLessThanOrEqual(columns.sidebar.left + 1);
      expect(columns.sidebar.right).toBeLessThanOrEqual(columns.thread.left + 1);
      expect(columns.thread.right).toBeLessThanOrEqual(columns.details.left + 1);
      expect(columns.details.right).toBeLessThanOrEqual(size.width + 1);
    }
    await expect(page.locator(".app-topbar")).toHaveCount(0);
  }

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/app/chat");
  await expect(page.locator(".conversation-item")).toHaveCount(2);
  await expect(page.locator(".conversation-item").filter({ hasText: `@${secondUsername}` })).toBeVisible();
  await expect(page.locator(".conversation-item").filter({ hasText: `@${scrollPeerUsername}` })).toBeVisible();
  await page.getByRole("button", { name: "Hide conversations" }).click();
  await expect(page.getByRole("button", { name: "Show conversations" })).toBeVisible();
  await expect(page.locator(".chat-sidebar-reopen use")).toHaveAttribute("href", /#i-sidebar$/);
  await page.getByRole("button", { name: "Show conversations" }).click();

  for (const size of [
    { width: 320, height: 568 },
    { width: 360, height: 800 },
    { width: 375, height: 812 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
    { width: 768, height: 1024 },
    { width: 1024, height: 768 },
    { width: 1024, height: 1366 },
    { width: 1280, height: 800 },
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
    { width: 1600, height: 900 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(size);
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth, `chat page horizontal overflow at ${size.width}x${size.height}`).toBeLessThanOrEqual(size.width);
    await expect(page.locator("[data-theme-toggle], .theme-button")).toHaveCount(0);
    const notesLayout = await page.evaluate(() => {
      const sidebar = document.querySelector(".conversation-sidebar")!.getBoundingClientRect();
      const search = document.querySelector(".conversation-search")!.getBoundingClientRect();
      const notes = document.querySelector(".cadux-notes")!.getBoundingClientRect();
      const strip = document.querySelector(".cadux-notes-strip")!.getBoundingClientRect();
      const list = document.querySelector(".conversation-list")!.getBoundingClientRect();
      return {
        sidebarLeft: sidebar.left,
        sidebarRight: sidebar.right,
        searchBottom: search.bottom,
        notesTop: notes.top,
        notesBottom: notes.bottom,
        stripLeft: strip.left,
        stripRight: strip.right,
        listTop: list.top,
      };
    });
    expect(notesLayout.notesTop).toBeGreaterThanOrEqual(notesLayout.searchBottom - 1);
    expect(notesLayout.listTop).toBeGreaterThanOrEqual(notesLayout.notesBottom - 1);
    expect(notesLayout.stripLeft).toBeGreaterThanOrEqual(notesLayout.sidebarLeft);
    expect(notesLayout.stripRight).toBeLessThanOrEqual(notesLayout.sidebarRight + 0.5);
    const layout = await page.evaluate(() => {
      const app = document.querySelector(".cadux-app")!.getBoundingClientRect();
      const rail = document.querySelector(".app-rail")!.getBoundingClientRect();
      const workspace = document.querySelector(".app-workspace")!.getBoundingClientRect();
      return {
        appLeft: app.left,
        appWidth: app.width,
        railWidth: rail.width,
        railDisplay: getComputedStyle(document.querySelector(".app-rail")!).display,
        workspaceLeft: workspace.left,
        workspaceWidth: workspace.width,
      };
    });
    if (size.width <= 1024) {
      await expect(page.locator(".app-rail")).toBeHidden();
      expect(layout.railWidth, `rail retains width at ${size.width}x${size.height}`).toBe(0);
      expect(layout.workspaceLeft, `workspace keeps rail offset at ${size.width}x${size.height}`).toBeCloseTo(layout.appLeft, 1);
      expect(layout.workspaceWidth, `workspace does not fill viewport at ${size.width}x${size.height}`).toBeCloseTo(layout.appWidth, 1);
    } else {
      await expect(page.locator(".app-rail")).toBeVisible();
      expect(layout.railWidth, "desktop rail width changed").toBeCloseTo(80, 0);
      expect(layout.workspaceLeft, "desktop workspace no longer follows the left rail").toBeCloseTo(layout.appLeft + 80, 0);
    }
    if (size.width <= 700) {
      await expect(page.getByRole("heading", { name: "Messages" })).toBeVisible();
      await expect(page.locator(".conversation-item").first()).toBeVisible();
    } else {
      await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
    }
    await page.locator(".conversation-create summary").click();
    const expandedPanel = page.locator(".conversation-create-panel");
    await expect(expandedPanel).toBeVisible();
    const panelBounds = await page.evaluate(() => {
      const sidebar = document.querySelector(".conversation-sidebar")!.getBoundingClientRect();
      const panel = document.querySelector(".conversation-create-panel")!.getBoundingClientRect();
      return {
        sidebarLeft: sidebar.left,
        sidebarRight: sidebar.right,
        panelLeft: panel.left,
        panelRight: panel.right,
      };
    });
    expect(panelBounds.panelLeft, `New Conversation panel clipped left at ${size.width}px`).toBeGreaterThanOrEqual(panelBounds.sidebarLeft + 8);
    expect(panelBounds.panelRight, `New Conversation panel clipped right at ${size.width}px`).toBeLessThanOrEqual(panelBounds.sidebarRight - 8);
    await page.getByRole("button", { name: "Close new conversation" }).click();
    await expect(page.locator(".conversation-create")).not.toHaveAttribute("open");
    if (size.width <= 1024) {
      await page.getByRole("button", { name: "Open account menu" }).click();
      for (const item of ["Profile", "Settings", "Switch account", "Help", "Sign out"]) {
        await expect(page.getByRole("menuitem", { name: item })).toBeVisible();
      }
      const menuBounds = await page.locator(".account-menu-popover").evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      });
      expect(menuBounds.left).toBeGreaterThanOrEqual(0);
      expect(menuBounds.top).toBeGreaterThanOrEqual(0);
      expect(menuBounds.right).toBeLessThanOrEqual(size.width);
      expect(menuBounds.bottom).toBeLessThanOrEqual(size.height);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menuitem", { name: "Profile" })).toBeHidden();
    }
  }

  await page.reload();
  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();

  // Verify mobile emoji containment in Profile Selection and Settings-only theme persistence.
  await page.goto("/app/profile");
  await expect(page).toHaveURL(/\/app\/profile$/);
  await expect(page.getByText("Google Account Photo")).toBeVisible();
  await expect(page.locator(".emoji-choice").first()).toBeVisible();
  for (const mobile of [
    { width: 320, height: 568 },
    { width: 360, height: 800 },
    { width: 375, height: 812 },
    { width: 430, height: 932 },
  ]) {
    await page.setViewportSize(mobile);
    const profileOverflow = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(profileOverflow, `profile page horizontal overflow at ${mobile.width}px`).toBeLessThanOrEqual(mobile.width);
    const emojiBounds = await page.evaluate(() => {
      const selector = document.querySelector(".emoji-selector")!.getBoundingClientRect();
      const items = Array.from(document.querySelectorAll(".emoji-choice")).map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right };
      });
      return { selectorLeft: selector.left, selectorRight: selector.right, items };
    });
    expect(emojiBounds.selectorLeft).toBeGreaterThanOrEqual(0);
    expect(emojiBounds.selectorRight).toBeLessThanOrEqual(mobile.width + 0.5);
    for (const item of emojiBounds.items) {
      expect(item.left, `emoji overflows selector left at ${mobile.width}px`).toBeGreaterThanOrEqual(emojiBounds.selectorLeft - 0.5);
      expect(item.right, `emoji overflows selector right at ${mobile.width}px`).toBeLessThanOrEqual(emojiBounds.selectorRight + 0.5);
      expect(item.left, `emoji crosses left viewport at ${mobile.width}px`).toBeGreaterThanOrEqual(0);
      expect(item.right, `emoji crosses right viewport at ${mobile.width}px`).toBeLessThanOrEqual(mobile.width + 0.5);
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Choose 🦊" }).click();
  await page.getByRole("button", { name: "Save profile picture" }).click();
  await expect(page.getByText("Profile picture saved.")).toBeVisible();

  await page.goto("/app/settings");
  await expect(page).toHaveURL(/\/app\/settings$/);
  await expect(page.locator(".theme-button")).toHaveCount(0);
  await page.getByRole("button", { name: "Dark" }).click();
  await expect(page.getByText("Theme saved.")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.goto("/app/chat");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("[data-theme-toggle], .theme-button")).toHaveCount(0);
  await page.goto("/app/settings");
  await page.getByRole("button", { name: "Light" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.goto("/app/chat");
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.getByRole("button", { name: "Open account menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Profile" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Help" }).click();
  await expect(page).toHaveURL(/\/support\/help$/);
  await page.goto("/app/chat");
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await page.getByRole("button", { name: "Open account menu" }).click();
  const switchPopupPromise = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: "Switch account" }).click();
  const switchPopup = await switchPopupPromise;
  await clickEmulatorPopupAccount(switchPopup, secondEmail);
  await expect(page.getByText("Switching accounts")).toHaveCount(0, { timeout: 30_000 });
  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.locator(".conversation-item")).toHaveCount(1);
  await expect(page.locator(".cadux-notes-strip")).not.toContainText("Peer private note");
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/app\/login$/);
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();

  const reauthPopupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const reauthPopup = await reauthPopupPromise;
  await clickEmulatorPopupAccount(reauthPopup, accountEmail);
  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.goto("/app/chat");
  await expect(page).toHaveURL(/\/app\/login$/);
  expect(runtimeErrors).toEqual([]);
});
