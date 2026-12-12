import { defineConfig } from "@playwright/test"

const baseURL = "http://127.0.0.1:34271"

export default defineConfig({
  testDir: "./tests/e2e",
  workers: 1,
  use: {
    baseURL,
    channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node scripts/start-test-app.mjs",
    url: baseURL + "/api/health",
    timeout: 90_000,
    reuseExistingServer: false,
  },
})
