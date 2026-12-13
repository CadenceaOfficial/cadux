import { expect, test } from "@playwright/test";

test("the promotional Open Web App link reaches Google sign-in on the Pages path", async ({ page }) => {
  await page.goto("/cadux/");
  const openApp = page.getByRole("link", { name: "Open Web App" }).first();
  await expect(openApp).toHaveAttribute("href", "/cadux/app");
  await openApp.click();

  await expect(page).toHaveURL(/\/cadux\/app\/login\/?$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
  const authCard = page.locator(".auth-card");
  await expect(authCard).toBeVisible();
  await expect.poll(() => authCard.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
  const googleSignIn = page.getByRole("button", { name: "Continue with Google" });
  await expect(googleSignIn).toBeVisible();

  if (process.env.VITE_FIREBASE_API_KEY && process.env.VITE_FIREBASE_APP_ID) {
    await expect(googleSignIn).toBeEnabled();
  } else {
    await expect(googleSignIn).toBeDisabled();
  }
});

test("the promotional Sign In link opens the same app login route on the Pages path", async ({ page }) => {
  await page.goto("/cadux/");
  const signIn = page.getByRole("link", { name: "Sign In" }).first();
  await expect(signIn).toHaveAttribute("href", "/cadux/app/login");
  await signIn.click();

  await expect(page).toHaveURL(/\/cadux\/app\/login\/?$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
});

test("the web entry in the download section opens the app on the Pages path", async ({ page }) => {
  await page.goto("/cadux/");
  const webEntry = page.locator(".download-grid a.download-card");
  await expect(webEntry).toHaveAttribute("href", "/cadux/app");
  await webEntry.click();

  await expect(page).toHaveURL(/\/cadux\/app\/login\/?$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
});

test("the mobile promotional menu keeps its app links usable on the Pages path", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/cadux/");
  await page.getByRole("button", { name: "Open menu" }).click();

  const navigation = page.getByRole("navigation", { name: "Primary" });
  const openApp = navigation.getByRole("link", { name: "Open Web App" });
  await expect(openApp).toHaveAttribute("href", "/cadux/app");
  await openApp.click();

  await expect(page).toHaveURL(/\/cadux\/app\/login\/?$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
});

test("GitHub Pages fallback restores dynamic chat routes into the app shell", async ({ page }) => {
  await page.goto("/cadux/app/chat/pages-fallback-check");
  await expect(page).toHaveURL(/\/cadux\/app\/login\/?$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
});
