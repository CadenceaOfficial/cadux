import { expect, test } from "@playwright/test";

const publicRoutes = [
  ["/about", "About Cadux"],
  ["/features", "Features"],
  ["/security", "Security"],
  ["/faq", "Frequently asked questions"],
  ["/contact", "Contact"],
  ["/download", "Download Cadux"],
] as const;

const documentRoutes = [
  ["/terms", "Terms and Conditions"],
  ["/privacy-policy", "Privacy Policy"],
  ["/age-restriction", "Age Restriction"],
  ["/acceptable-use", "Acceptable Use"],
  ["/community-guidelines", "Community Guidelines"],
  ["/grievance-redressal", "Grievance Redressal"],
  ["/account-deletion", "Account Deletion"],
  ["/data-retention", "Data Retention"],
  ["/legal-requests", "Legal Requests"],
  ["/cookie-policy", "Cookie Policy"],
  ["/support", "Support"],
  ["/support/help", "Help"],
  ["/support/report-a-problem", "Report a problem"],
  ["/support/safety", "Safety"],
] as const;

test("public, shared legal, and support routes render their own page", async ({ page }) => {
  const runtimeErrors: string[] = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));

  for (const [route, title] of [...publicRoutes, ...documentRoutes]) {
    await page.goto(route);
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(page).toHaveTitle(`${title} — Cadux`);
  }

  await page.goto("/security");
  await expect(page.getByText("Security document placeholder — content pending")).toBeVisible();
  await page.goto("/terms");
  await expect(page.getByText("Placeholder — content pending")).toBeVisible();
  expect(runtimeErrors).toEqual([]);
});

test("marketing links stay public while protected app routes require sign-in", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Open Web App" }).first()).toHaveAttribute("href", "/app");
  await expect(page.getByRole("link", { name: "Sign In" }).first()).toHaveAttribute("href", "/app/login");

  await page.getByRole("link", { name: "Open Web App" }).last().click();
  await expect(page).toHaveURL(/\/app\/login$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();

  await page.goto("/");
  await page.getByRole("link", { name: "Sign In" }).last().click();
  await expect(page).toHaveURL(/\/app\/login$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();

  await page.goto("/");
  const webDownloadEntry = page.locator(".download-grid a.download-card");
  await expect(webDownloadEntry).toHaveAttribute("href", "/app");
  await webDownloadEntry.click();
  await expect(page).toHaveURL(/\/app\/login$/);

  await page.goto("/app");
  await expect(page).toHaveURL(/\/app\/login$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeDisabled();
  await expect(page.getByText("Firebase setup is incomplete.")).toBeVisible();

  for (const route of ["/app/chat", "/app/settings", "/app/profile", "/app/onboarding"]) {
    await page.goto(route);
    await expect(page).toHaveURL(/\/app\/login$/);
  }
});

test("theme preference follows the system, persists, and public navigation works on mobile", async ({ page }) => {
  await page.goto("/");
  await expect.poll(() => page.locator("html").getAttribute("data-theme")).toBe("light");
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/about");
  const menu = page.getByRole("button", { name: "Open menu" });
  const menuBox = await menu.boundingBox();
  expect(menuBox).not.toBeNull();
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(375);
  await menu.click();
  const navigation = page.getByRole("navigation", { name: "Public website" });
  await expect(navigation).toBeVisible();
  await expect(page.getByRole("button", { name: "Close menu" })).toHaveAttribute("aria-expanded", "true");
  await expect(navigation.getByRole("link", { name: "Sign In" })).toHaveAttribute("href", "/app/login");
  await expect(navigation.getByRole("link", { name: "Open Web App" })).toHaveAttribute("href", "/app");
  await navigation.getByRole("link", { name: "Open Web App" }).click();
  await expect(page).toHaveURL(/\/app\/login$/);
  await expect(page.getByRole("heading", { level: 1, name: "Welcome to Cadux." })).toBeVisible();
});

test("Firebase Hosting sends the configured security headers", async ({ request }) => {
  test.skip(!process.env.CADUX_E2E_BASE_URL, "Firebase Hosting headers are checked in the Hosting emulator run.");
  const response = await request.get("/");
  expect(response.ok()).toBeTruthy();
  const headers = response.headers();
  expect(headers["content-security-policy"]).toContain("default-src 'self'");
  expect(headers["strict-transport-security"]).toContain("max-age=15552000");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
});

test("marketing and login layouts fit all requested viewport widths", async ({ page }) => {
  const sizes = [
    { width: 320, height: 568 },
    { width: 375, height: 812 },
    { width: 430, height: 932 },
    { width: 768, height: 1024 },
    { width: 1024, height: 1366 },
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
  ];

  for (const size of sizes) {
    await page.setViewportSize(size);
    await page.goto("/");
    await expect(page.locator("#main")).toBeVisible();
    const marketingWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(marketingWidth, `marketing overflow at ${size.width}x${size.height}`).toBeLessThanOrEqual(size.width);

    await page.goto("/about");
    const publicWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(publicWidth, `public page overflow at ${size.width}x${size.height}`).toBeLessThanOrEqual(size.width);

    await page.goto("/app/login");
    const loginCard = await page.locator(".auth-card").boundingBox();
    expect(loginCard, `login card missing at ${size.width}x${size.height}`).not.toBeNull();
    expect(loginCard!.x, `login card left edge at ${size.width}x${size.height}`).toBeGreaterThanOrEqual(0);
    expect(loginCard!.x + loginCard!.width, `login card right edge at ${size.width}x${size.height}`).toBeLessThanOrEqual(size.width + 1);
    const loginWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(loginWidth, `login overflow at ${size.width}x${size.height}`).toBeLessThanOrEqual(size.width);
  }
});
