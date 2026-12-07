import { expect, test } from "@playwright/test";

async function createGoogleEmulatorAccount(page: import("@playwright/test").Page, displayName: string) {
  const email = `cadux-e2e-${crypto.randomUUID()}@example.test`;
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const popup = await popupPromise;
  await popup.getByText("Add new account").click();
  await popup.locator("#email-input").fill(email);
  await popup.locator("#display-name-input").fill(displayName);
  await popup.getByRole("button", { name: /Sign in with Google.com/ }).last().click();
  return email;
}

async function finishAdultOnboarding(page: import("@playwright/test").Page, displayName: string) {
  await expect(page.getByRole("heading", { name: "Set up your account." })).toBeVisible();
  await page.getByLabel("Display name").fill(displayName);
  await page.getByLabel("Date of birth").fill("1990-01-01");

  const continueButton = page.getByRole("button", { name: "Continue to Cadux" });
  await expect(continueButton).toBeDisabled();
  await page.getByLabel("I confirm that I am at least 18 years old.").check();
  await expect(continueButton).toBeDisabled();
  await page.getByLabel(/I have read and agree to the Cadux/).check();
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
}

test("Google emulator sign-in completes onboarding, preserves refresh, and opens chat", async ({ page }) => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });

  await page.goto("/app/login");
  const accountEmail = await createGoogleEmulatorAccount(page, "Cadux Test Adult");
  await finishAdultOnboarding(page, "Cadux Test Adult");

  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await expect(page.getByText("Your conversations will appear here.")).toBeVisible();

  for (const size of [
    { width: 320, height: 568 },
    { width: 375, height: 812 },
    { width: 430, height: 932 },
    { width: 768, height: 1024 },
    { width: 1024, height: 1366 },
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(size);
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth, `chat page horizontal overflow at ${size.width}x${size.height}`).toBeLessThanOrEqual(size.width);
    if (size.width <= 700) {
      await expect(page.getByRole("heading", { name: "Messages" })).toBeVisible();
      await expect(page.getByText("Your conversations will appear here.")).toBeVisible();
    } else {
      await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
    }
  }

  await page.reload();
  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await page.locator(".app-signout").click();
  await expect(page).toHaveURL(/\/app\/login$/);
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();

  const reauthPopupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const reauthPopup = await reauthPopupPromise;
  await reauthPopup.getByText(accountEmail, { exact: true }).click();
  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await page.locator(".app-signout").click();
  await page.goto("/app/chat");
  await expect(page).toHaveURL(/\/app\/login$/);
  expect(runtimeErrors).toEqual([]);
});
