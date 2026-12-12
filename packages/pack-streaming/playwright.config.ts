import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const packageDirectory = dirname(fileURLToPath(import.meta.url));
const fixtureDirectory = resolve(packageDirectory, "../../fixtures/broken-streaming-web");

// Keep Chromium profile/temp files repo-local: OS temp cleaners that wipe
// %TEMP% mid-run otherwise break browser launches en masse.
if (process.env["TVDOCTOR_TEST_TMP"] !== "system") {
  const testTmp = resolve(packageDirectory, "../../.tmp/playwright-tmp");
  mkdirSync(testTmp, { recursive: true });
  process.env["TEMP"] = testTmp;
  process.env["TMP"] = testTmp;
}

export default defineConfig({
  testDir: "./integration",
  fullyParallel: false,
  forbidOnly: process.env["CI"] !== undefined,
  failOnFlakyTests: process.env["CI"] !== undefined,
  retries: 1,
  timeout: 600_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: "http://127.0.0.1:4186",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dev -- --port 4186 --strictPort",
    cwd: fixtureDirectory,
    port: 4186,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
