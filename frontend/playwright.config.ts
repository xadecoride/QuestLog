import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests", fullyParallel: false, workers: 1, timeout: 60_000,
  expect: { timeout: 10_000 }, forbidOnly: !!process.env.CI, retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL: "http://127.0.0.1:4179", viewport: { width: 1440, height: 900 }, timezoneId: "UTC", trace: "retain-on-failure", screenshot: "only-on-failure", launchOptions: { ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}), args: ["--no-sandbox"] } },
  webServer: { command: "npm run preview -- --port 4179 --strictPort", url: "http://127.0.0.1:4179", reuseExistingServer: false, timeout: 30_000 },
});
