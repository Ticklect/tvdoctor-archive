/* global URL, process */
import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

// Playwright evaluates this config again in worker processes. Persist the
// chosen port in the launch parent's environment so every worker inherits the
// SAME baseURL, rather than independently choosing a different port.
let fixturePort = Number(process.env.TVDOCTOR_LAB_V2_TEST_PORT ?? "0");
if (!Number.isInteger(fixturePort) || fixturePort <= 0 || fixturePort > 65535) {
  const chooser = createServer();
  await new Promise((resolve, reject) => {
    chooser.once("error", reject);
    chooser.listen(0, "127.0.0.1", resolve);
  });
  const chosenAddress = chooser.address();
  if (!chosenAddress || typeof chosenAddress === "string") throw new Error("Playwright fixture port unavailable");
  fixturePort = chosenAddress.port;
  await new Promise((resolve, reject) => chooser.close((error) => error ? reject(error) : resolve()));
  process.env.TVDOCTOR_LAB_V2_TEST_PORT = String(fixturePort);
}

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.mjs",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 18_000,
  expect: { timeout: 5000 },
  use: {
    baseURL: "http://127.0.0.1:" + fixturePort,
    browserName: "chromium",
    viewport: { width: 1280, height: 850 },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node fixtures/reliability-lab-v2/server.mjs",
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    url: "http://127.0.0.1:" + fixturePort + "/health",
    env: { TVDOCTOR_LAB_V2_PORT: String(fixturePort) },
    reuseExistingServer: false,
    timeout: 20_000,
  },
  reporter: [["list"]],
  outputDir: "./.results/playwright-" + fixturePort,
  forbidOnly: process.env.CI !== undefined,
});
