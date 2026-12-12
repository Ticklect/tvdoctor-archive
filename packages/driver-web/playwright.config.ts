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
  testDir: "./test",
  // Vitest regression tests are discovered by the root unit-test gate.
  // Playwright runs only browser specifications, not Vitest suites.
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  forbidOnly: process.env["CI"] !== undefined,
  failOnFlakyTests: process.env["CI"] !== undefined,
  retries: 1,
  timeout: 20_000,
  use: {
    baseURL: "http://127.0.0.1:4179",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dev -- --port 4179 --strictPort",
    cwd: fixtureDirectory,
    port: 4179,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
