import { expect, test } from "@playwright/test";

async function createGoogleEmulatorAccount(page: import("@playwright/test").Page, displayName: string) {
  const email = `cadux-e2e-${crypto.randomUUID()}@example.test`;
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const popup = await popupPromise;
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

  await page.getByRole("button", { name: "Hide conversations" }).click();
  await expect(page.getByRole("button", { name: "Show conversations" })).toBeVisible();
  await page.getByRole("button", { name: "Show conversations" }).click();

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
    if (size.width <= 1024) await expect(page.locator(".app-rail")).toBeHidden();
    else await expect(page.locator(".app-rail")).toBeVisible();
    if (size.width <= 1024) await expect(page.locator(".app-rail")).toBeHidden();
    else await expect(page.locator(".app-rail")).toBeVisible();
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
  await switchPopup.getByText(accountEmail, { exact: true }).click();
  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/app\/login$/);
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();

  const reauthPopupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const reauthPopup = await reauthPopupPromise;
  await reauthPopup.getByText(accountEmail, { exact: true }).click();
  await expect(page).toHaveURL(/\/app\/chat$/);
  await expect(page.getByRole("heading", { name: "Your messages live here." })).toBeVisible();
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.goto("/app/chat");
  await expect(page).toHaveURL(/\/app\/login$/);
  expect(runtimeErrors).toEqual([]);
});
