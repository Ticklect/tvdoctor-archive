import { expect, test } from "@playwright/test";
import { URL } from "node:url";
import { PlaywrightWebDriver } from "../src/index.js";

test("bounded network-entry retention preserves order, counters, failures, reset and launch", async () => {
  const driver = new PlaywrightWebDriver({ maxPendingNetworkRequests: 4, recentNetworkEntries: 3 });
  try {
    await driver.launch({ id: "network-retention-regression", launchUri: "about:blank" });
    const page = driver.getPage();
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/fail") {
        await route.abort("failed");
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: url.pathname === "/" ? "text/html" : "text/plain",
        body: url.pathname === "/"
          ? '<!doctype html><html><head><link rel="icon" href="data:," /></head><body>offline</body></html>'
          : "ok",
      });
    });
    await page.goto("http://network-retention.test/");
    const before = driver.getNetworkSnapshot();

    await page.evaluate(async () => {
      for (let index = 0; index < 5; index += 1) {
        await fetch(`/req/${index}`, { cache: "no-store" }).then((response) => response.text());
      }
    });
    await expect.poll(() => driver.getNetworkSnapshot().requestsSucceeded).toBe(before.requestsSucceeded + 5);

    const overflow = driver.getNetworkSnapshot();
    expect(overflow.requestsStarted - before.requestsStarted).toBe(5);
    expect(overflow.requestsSucceeded - before.requestsSucceeded).toBe(5);
    expect(overflow.requestsFailed).toBe(before.requestsFailed);
    expect(overflow.requestsInFlight).toBe(0);
    expect(overflow.pendingRequestsTracked).toBe(0);
    expect(overflow.pendingRequestsDropped).toBe(0);
    expect(overflow.recentEntries.map((entry) => new URL(entry.url).pathname)).toEqual([
      "/req/2",
      "/req/3",
      "/req/4",
    ]);
    expect(overflow.recentEntries.every((entry) => entry.outcome === "succeeded" && entry.status === 200)).toBe(true);

    await page.evaluate(async () => {
      try {
        await fetch("/fail", { cache: "no-store" });
      } catch {
        // Expected: the route intentionally aborts this request.
      }
    });
    await expect.poll(() => driver.getNetworkSnapshot().requestsFailed).toBe(before.requestsFailed + 1);
    expect(driver.getNetworkSnapshot().recentEntries.at(-1)?.outcome).toBe("failed");

    await driver.reset("reload");
    await expect.poll(() => driver.getNetworkSnapshot().requestsSucceeded).toBe(1);
    expect(driver.getNetworkSnapshot().recentEntries.map((entry) => new URL(entry.url).pathname)).toEqual(["/"]);

    await driver.launch({ id: "network-retention-relaunch", launchUri: "about:blank" });
    expect(driver.getNetworkSnapshot()).toEqual({
      requestsStarted: 0,
      requestsSucceeded: 0,
      requestsFailed: 0,
      requestsInFlight: 0,
      pendingRequestsTracked: 0,
      pendingRequestsDropped: 0,
      recentEntries: [],
    });
  } finally {
    await driver.close();
  }
});
