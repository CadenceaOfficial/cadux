import { expect, test, type BrowserContext, type Page } from "@playwright/test";

declare global {
  interface Window {
    __caduxTestPeerConnections?: RTCPeerConnection[];
  }
}

async function installPeerConnectionSpy(context: BrowserContext) {
  await context.addInitScript(() => {
    const NativePeerConnection = window.RTCPeerConnection;
    window.__caduxTestPeerConnections = [];
    if (!NativePeerConnection) return;
    window.RTCPeerConnection = class TrackedPeerConnection extends NativePeerConnection {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        window.__caduxTestPeerConnections?.push(this);
      }
    } as typeof RTCPeerConnection;
  });
}

async function onboardGoogleEmulatorAccount(page: Page, displayName: string, username: string) {
  const email = `cadux-call-${crypto.randomUUID()}@example.test`;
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
  await page.getByLabel("Date of birth").fill("1995-05-15");
  await page.getByLabel("I confirm that I am at least 18 years old.").check();
  await page.getByLabel(/I have read and agree to the Cadux/).check();
  const continueButton = page.getByRole("button", { name: "Continue to Cadux" });
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
  await expect(page).toHaveURL(/\/app\/chat$/);
  return { email, username };
}

async function readInboundRtpStats(page: Page, kind: "audio" | "video") {
  return page.evaluate(async (mediaKind) => {
    const pcs = window.__caduxTestPeerConnections ?? [];
    for (let i = pcs.length - 1; i >= 0; i -= 1) {
      const pc = pcs[i];
      if (!pc || pc.connectionState === "closed") continue;
      const stats = await pc.getStats();
      for (const report of stats.values()) {
        if (report.type === "inbound-rtp" && report.kind === mediaKind) {
          return {
            connectionState: pc.connectionState,
            iceConnectionState: pc.iceConnectionState,
            bytesReceived: Number(report.bytesReceived ?? 0),
            packetsReceived: Number(report.packetsReceived ?? 0),
            framesDecoded: Number((report as { framesDecoded?: number }).framesDecoded ?? 0),
          };
        }
      }
    }
    return null;
  }, kind);
}

test("two authenticated peers exchange real WebRTC voice & video media, reject/miss calls, handle permission denial, and record Call History", async ({ browser }) => {
  const runtimeErrors: string[] = [];
  const suffix = crypto.randomUUID().slice(0, 8);

  const callerContext = await browser.newContext();
  const calleeContext = await browser.newContext();
  await installPeerConnectionSpy(callerContext);
  await installPeerConnectionSpy(calleeContext);

  const callerPage = await callerContext.newPage();
  const calleePage = await calleeContext.newPage();
  callerPage.on("pageerror", (error) => runtimeErrors.push(`caller:${error.message}`));
  calleePage.on("pageerror", (error) => runtimeErrors.push(`callee:${error.message}`));

  try {
    const caller = await onboardGoogleEmulatorAccount(callerPage, "Caller One", `call_a_${suffix}`);
    const callee = await onboardGoogleEmulatorAccount(calleePage, "Callee Two", `call_b_${suffix}`);
    await expect(callerPage.getByTestId("test-mode-banner")).toContainText("TEST MODE");
    await expect(calleePage.getByTestId("test-mode-banner")).toContainText("TEST MODE");

    // Create 1:1 direct conversation
    await callerPage.locator(".conversation-create summary").click();
    await callerPage.getByLabel("Start one-to-one").fill(callee.username);
    await callerPage.getByRole("button", { name: "Start chat" }).click();
    await expect(callerPage).toHaveURL(/\/app\/chat\/dm_[a-f0-9]{64}$/);
    const chatUrl = callerPage.url();

    // Verify Callee sees the conversation so notifications/profiles resolve quickly
    await expect(calleePage.locator(".conversation-item").filter({ hasText: `@${caller.username}` })).toBeVisible();

    // 1. Voice call + real RTP audio transmission + controls + duration + Call History
    await callerPage.getByRole("button", { name: "Voice call" }).click();
    await expect(callerPage.getByRole("dialog", { name: `Voice call with @${callee.username}` })).toBeVisible();

    const incomingVoice = calleePage.getByRole("alertdialog", { name: "Incoming call" });
    await expect(incomingVoice).toBeVisible();
    await expect(incomingVoice).toContainText(`@${caller.username}`);
    await expect(incomingVoice).toContainText("Incoming voice call");

    await incomingVoice.getByRole("button", { name: "Accept call" }).click();

    await expect(callerPage.getByTestId("call-status-text")).toHaveText(/^\d+:\d{2}$/);
    await expect(calleePage.getByTestId("call-status-text")).toHaveText(/^\d+:\d{2}$/);

    await expect.poll(async () => (await readInboundRtpStats(callerPage, "audio"))?.bytesReceived ?? 0).toBeGreaterThan(0);
    await expect.poll(async () => (await readInboundRtpStats(calleePage, "audio"))?.bytesReceived ?? 0).toBeGreaterThan(0);

    // Controls: mute/unmute & honest Web audio output (remote audio unmuted, never fake-muted)
    await callerPage.getByRole("button", { name: "Mute microphone" }).click();
    await expect(callerPage.getByRole("button", { name: "Unmute microphone" })).toHaveAttribute("aria-pressed", "true");
    await expect(calleePage.getByTestId("call-peer-mic-muted")).toBeVisible();
    await expect(calleePage.getByTestId("call-remote-audio")).toHaveJSProperty("muted", false);
    const defaultOutputBtn = calleePage.getByRole("button", { name: "Audio output: System default" });
    if (await defaultOutputBtn.isVisible().catch(() => false)) {
      await expect(defaultOutputBtn).toBeDisabled();
    } else {
      await expect(calleePage.getByRole("button", { name: "Choose audio output" })).toBeVisible();
    }

    await callerPage.getByRole("button", { name: "End call" }).click();
    await expect(callerPage.getByRole("dialog")).toHaveCount(0);
    await expect(calleePage.getByTestId("call-status-text")).toContainText("Call ended.");
    await calleePage.getByRole("button", { name: "Close" }).click();
    await expect(calleePage.getByRole("dialog")).toHaveCount(0);

    // 2. Rejected call
    await callerPage.getByRole("button", { name: "Voice call" }).click();
    await expect(calleePage.getByRole("alertdialog", { name: "Incoming call" })).toBeVisible();
    await calleePage.getByRole("button", { name: "Decline call" }).click();
    await expect(callerPage.getByTestId("call-status-text")).toContainText("declined");
    await callerPage.getByRole("button", { name: "Close" }).click();

    // 3. Cancelled / missed call
    await callerPage.getByRole("button", { name: "Voice call" }).click();
    await expect(calleePage.getByRole("alertdialog", { name: "Incoming call" })).toBeVisible();
    await callerPage.getByRole("button", { name: "End call" }).click();
    await expect(calleePage.getByRole("alertdialog", { name: "Incoming call" })).toHaveCount(0);

    // 4. Video call + real video frame decoding on both sides
    await callerPage.getByRole("button", { name: "Video call" }).click();
    const incomingVideo = calleePage.getByRole("alertdialog", { name: "Incoming call" });
    await expect(incomingVideo).toContainText("Incoming video call");
    await incomingVideo.getByRole("button", { name: "Accept call" }).click();

    await expect(callerPage.getByTestId("call-status-text")).toHaveText(/^\d+:\d{2}$/);
    await expect(calleePage.getByTestId("call-status-text")).toHaveText(/^\d+:\d{2}$/);

    await expect.poll(async () => {
      return callerPage.evaluate(() => {
        const video = document.querySelector<HTMLVideoElement>("[data-testid='call-remote-video']");
        return video ? video.videoWidth : 0;
      });
    }).toBeGreaterThan(0);

    await expect.poll(async () => {
      return calleePage.evaluate(() => {
        const video = document.querySelector<HTMLVideoElement>("[data-testid='call-remote-video']");
        return video ? video.videoWidth : 0;
      });
    }).toBeGreaterThan(0);

    await expect.poll(async () => (await readInboundRtpStats(callerPage, "video"))?.framesDecoded ?? 0).toBeGreaterThan(0);
    await expect.poll(async () => (await readInboundRtpStats(calleePage, "video"))?.framesDecoded ?? 0).toBeGreaterThan(0);

    // Toggle camera off/on cleanly without disconnecting call & sync camera state to peer
    await callerPage.getByTestId("call-stage").click({ position: { x: 20, y: 120 } });
    await callerPage.getByRole("button", { name: "Turn camera off" }).click();
    await expect(callerPage.getByTestId("call-local-off-placeholder")).toBeVisible();
    await expect(calleePage.getByTestId("call-remote-placeholder")).toBeVisible();
    await callerPage.getByRole("button", { name: "Turn camera on" }).click();
    await expect(callerPage.getByTestId("call-local-off-placeholder")).toHaveCount(0);

    await callerPage.getByRole("button", { name: "End call" }).click();
    await expect(callerPage.getByRole("dialog")).toHaveCount(0);
    await expect(calleePage.getByTestId("call-status-text")).toContainText("Call ended.");
    await calleePage.getByRole("button", { name: "Close" }).click();
    await expect(calleePage.getByRole("dialog")).toHaveCount(0);

    // 5. Call History verification on desktop & mobile viewport
    await callerPage.getByRole("button", { name: "Calls" }).click();
    const callerHistory = callerPage.getByRole("list", { name: "Call history" });
    await expect(callerHistory).toContainText(`@${callee.username}`);
    await expect(callerHistory).toContainText("Outgoing");
    await expect(callerHistory).toContainText("Rejected");
    await expect(callerHistory).toContainText("Video");

    await calleePage.setViewportSize({ width: 390, height: 844 });
    const backBtn = calleePage.getByRole("button", { name: "Back to conversations" });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
    await calleePage.getByRole("button", { name: "Call history" }).click();
    const calleeHistory = calleePage.getByRole("list", { name: "Call history" });
    await expect(calleeHistory).toContainText(`@${caller.username}`);
    await expect(calleeHistory).toContainText("Incoming");
    await expect(calleeHistory).toContainText("Missed");
    await expect(calleeHistory).toContainText("Rejected");
    expect(await calleePage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const callsBeforeDelete = await callerHistory.getByRole("listitem").count();
    const firstCallRow = callerHistory.getByRole("listitem").first();
    await firstCallRow.getByRole("button", {
      name: `Delete @${callee.username} call from your history`,
    }).click();
    await expect(callerHistory.getByRole("listitem")).toHaveCount(callsBeforeDelete - 1);
    await expect(calleeHistory.getByRole("listitem")).not.toHaveCount(0);

    callerPage.once("dialog", (dialog) => dialog.accept());
    await callerPage.getByRole("button", { name: "Clear history" }).click();
    await expect(callerHistory).toHaveCount(0);
    await expect(calleeHistory.getByRole("listitem")).not.toHaveCount(0);

    // 6. Permission denial graceful feedback
    await callerPage.goto(chatUrl);
    await expect(callerPage.getByRole("button", { name: "Voice call" })).toBeVisible();
    await callerPage.evaluate(() => {
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          throw new DOMException("Permission denied by test", "NotAllowedError");
        },
      });
    });
    await callerPage.getByRole("button", { name: "Voice call" }).click();
    await expect(callerPage.getByRole("dialog").getByRole("alert")).toContainText(/microphone access/i);
    await callerPage.getByRole("button", { name: "Close" }).click();

    expect(runtimeErrors).toEqual([]);
  } finally {
    await callerContext.close();
    await calleeContext.close();
  }
});
