import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "pages-deployment.spec.ts",
  fullyParallel: false,
  reporter: "list",
  timeout: 30_000,
  expect: { timeout: 7_000 },
  use: {
    baseURL: "http://127.0.0.1:4185",
    browserName: "chromium",
    launchOptions: { channel: "chrome" },
    colorScheme: "light",
    headless: true,
  },
  webServer: {
    command: "node tests/e2e/pages-server.mjs",
    url: "http://127.0.0.1:4185/cadux/",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
