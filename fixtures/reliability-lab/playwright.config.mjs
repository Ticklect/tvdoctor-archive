/* global URL */
import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.mjs",
  retries: 0,
  workers: 1,
  timeout: 20_000,
  expect: { timeout: 4_000 },
  use: {
    baseURL: "http://127.0.0.1:4187",
    browserName: "chromium",
    viewport: { width: 1270, height: 850 },
    trace: "retain-on-failure",
  },
  reporter: [["list"]],
  webServer: {
    command: "node fixtures/reliability-lab/server.mjs",
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    url: "http://127.0.0.1:4187/health",
    reuseExistingServer: false,
    timeout: 15_000,
  },
  outputDir: "./.results/playwright",
});
