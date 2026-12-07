import { defineConfig } from "@playwright/test";

const externalBaseUrl = process.env.CADUX_E2E_BASE_URL;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "routes.spec.ts",
  fullyParallel: false,
  reporter: "list",
  timeout: 30_000,
  expect: { timeout: 7_000 },
  use: {
    baseURL: externalBaseUrl ?? "http://127.0.0.1:4173",
    browserName: "chromium",
    launchOptions: { channel: "chrome" },
    colorScheme: "light",
    headless: true,
    trace: "retain-on-failure",
  },
  webServer: externalBaseUrl ? undefined : {
    command: "npm run dev -- --host 127.0.0.1 --port 4173",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
