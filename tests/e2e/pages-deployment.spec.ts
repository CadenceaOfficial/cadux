import { expect, test } from "@playwright/test";

test("the promotional Open Web App link reaches Google sign-in on the Pages path", async ({ page }) => {
  await page.goto("/cadux/");
  await page.getByRole("link", { name: "Open Web App" }).first().click();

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

test("GitHub Pages fallback restores dynamic chat routes into the app shell", async ({ page }) => {
  await page.goto("/cadux/app/chat/pages-fallback-check");
  await expect(page).toHaveURL(/\/cadux\/app\/login\/?$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
});
