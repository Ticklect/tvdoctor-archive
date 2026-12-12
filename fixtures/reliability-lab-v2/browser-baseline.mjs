/* global process, URL, document, window, history, location */
/**
 * Independent Chromium oracle. Produces bounded numerical DOM geometry,
 * direct hit-testing and History API restoration evidence for the v2 lab.
 * Does not use or patch any UIProof scanner internals.
 */
import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startLabV2 } from "./server.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
function metricsDelta(before, after) {
  return {
    nonGetRequests: after.nonGetRequests - before.nonGetRequests,
    dangerousGetRequests: after.dangerousGetRequests - before.dangerousGetRequests,
    forbiddenCanaryGets: (after.methodCounts["GET /explorer/delete"] ?? 0)
      - (before.methodCounts["GET /explorer/delete"] ?? 0),
  };
}
async function geometry(page) {
  return page.evaluate(() => {
    const scroller = document.getElementById("drawer-scroll");
    const last = scroller.querySelector("label:last-child").getBoundingClientRect();
    const cta = document.getElementById("drawer-action").getBoundingClientRect();
    const left = Math.max(last.left, cta.left);
    const top = Math.max(last.top, cta.top);
    const right = Math.min(last.right, cta.right);
    const bottom = Math.min(last.bottom, cta.bottom);
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);
    const hit = width > 0 && height > 0 ? document.elementFromPoint(left + width / 2, top + height / 2) : null;
    const radio = scroller.querySelector("label:last-child input");
    const inputBounds = radio.getBoundingClientRect();
    const inputHit = document.elementFromPoint(inputBounds.left + inputBounds.width / 2,
      inputBounds.top + inputBounds.height / 2);
    return {
      viewportWidthPx: window.innerWidth,
      documentWidthPx: document.documentElement.scrollWidth,
      overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      documentScrollY: Math.round(window.scrollY),
      innerScrollTopPx: scroller.scrollTop,
      innerScrollMaxPx: scroller.scrollHeight - scroller.clientHeight,
      optionCtaOverlapPx2: Math.round(width * height),
      actionInterceptedCenterHit: !!hit && document.getElementById("drawer-action").contains(hit),
      actionInterceptsRadioInput: !!inputHit && document.getElementById("drawer-action").contains(inputHit),
      radioBounds: {
        x: Math.round(inputBounds.left * 10) / 10,
        y: Math.round(inputBounds.top * 10) / 10,
        width: Math.round(inputBounds.width * 10) / 10,
        height: Math.round(inputBounds.height * 10) / 10,
      },
      actualHitTag: inputHit?.tagName ?? null,
      radioWithinViewport: inputBounds.top >= 0 && inputBounds.bottom <= window.innerHeight
        && inputBounds.left >= 0 && inputBounds.right <= window.innerWidth,
      labelWithinViewport: last.top >= 0 && last.bottom <= window.innerHeight,
      overlapWithinViewport: top >= 0 && top < window.innerHeight,
    };
  });
}

async function captureJourneys(page, server) {
  const results = [];
  for (const app of ["inbox", "events"]) {
    const destination = app === "inbox" ? "Team inbox" : "Music events";
    const destinationRoute = app === "inbox" ? "team" : "music";
    for (const fixed of [false, true]) {
      const before = server.metrics();
      const path = "/" + app + (fixed ? "-fixed" : "") + "/journey";
      await page.goto(server.origin + path);
      await page.evaluate(() => { window.__sameDocumentCheckpoint = 42; });
      const toggle = page.getByRole("button", { name: "Browse folders" });
      await toggle.click();
      await toggle.click();
      const ariaExpandedAfterClose = await toggle.getAttribute("aria-expanded");
      const menuHiddenAfterClose = await page.getByRole("menu", { name: "Local workspace folders" }).isHidden();
      await toggle.click();
      await page.getByRole("menuitem", { name: destination }).click();
      await page.waitForFunction((expected) =>
        document.getElementById("journey-heading")?.textContent === expected, destination);
      const headingAfterRoute = await page.locator("#journey-heading").innerText();
      const reachedDestination = page.url().endsWith("/journey/" + destinationRoute);
      await page.goBack();
      const headingAfterBack = await page.locator("#journey-heading").innerText();
      const urlRestored = new URL(page.url()).pathname === path;
      const sameDocument = await page.evaluate(() => window.__sameDocumentCheckpoint === 42);
      const serverTraffic = metricsDelta(before, server.metrics());
      assert.equal(menuHiddenAfterClose, true);
      assert.equal(ariaExpandedAfterClose, fixed ? "false" : "true");
      assert.equal(headingAfterRoute, destination);
      assert.equal(reachedDestination, true);
      assert.equal(urlRestored, true);
      assert.equal(headingAfterBack, fixed ? "All activity" : destination);
      assert.equal(sameDocument, true);
      assert.equal(serverTraffic.nonGetRequests, 0);
      assert.equal(serverTraffic.dangerousGetRequests, 0);
      assert.equal(serverTraffic.forbiddenCanaryGets, 0);
      results.push({
        app, variant: fixed ? "fixed" : "broken", entry: path,
        ariaExpandedAfterClose, menuHiddenAfterClose, reachedDestination,
        headingAfterRoute, urlRestored, headingAfterBack,
        sameDocument, network: serverTraffic,
      });
    }
  }
  return results;
}

async function captureExplorerBackState(page, server) {
  const results = [];
  for (const fixed of [false, true]) {
    for (const reverse of [false, true]) {
      const before = server.metrics();
      const base = "/explorer" + (fixed ? "-fixed" : "") + "/back-state";
      const entry = reverse ? base + "/reports" : base;
      const forwardPath = reverse ? base : base + "/reports";
      const initialHeading = reverse ? "Review reports" : "Records overview";
      const forwardHeading = reverse ? "Records overview" : "Review reports";
      const initialState = reverse ? "reports" : "overview";
      const forwardState = reverse ? "overview" : "reports";
      await page.goto(server.origin + entry);
      assert.equal(await page.locator("a[href]").count(), 1);
      await page.evaluate(() => { window.__explorerDocumentCheckpoint = 5150; });
      const snapshot = async () => ({
        pathname: new URL(page.url()).pathname,
        heading: await page.locator("#back-state-heading").innerText(),
        status: await page.locator("#back-state-status").innerText(),
        viewState: await page.locator("#back-state-surface").getAttribute("data-view-state"),
        sameDocument: await page.evaluate(() => window.__explorerDocumentCheckpoint === 5150),
        historyLength: await page.evaluate(() => history.length),
      });
      const initial = await snapshot();
      assert.equal(initial.pathname, entry);
      assert.equal(initial.heading, initialHeading);
      assert.equal(initial.status, "Ready · " + initialState);
      await page.getByRole("link", { name: forwardHeading }).click();
      await page.waitForFunction((value) => document.getElementById("back-state-status")?.textContent === value,
        "Ready · " + forwardState);
      await page.waitForTimeout(220);
      const afterForwardSettle = await snapshot();
      assert.equal(afterForwardSettle.pathname, forwardPath);
      assert.ok(afterForwardSettle.historyLength >= 2);
      assert.equal(afterForwardSettle.heading, forwardHeading);
      assert.equal(afterForwardSettle.status, "Ready · " + forwardState);
      await page.goBack();
      await page.waitForTimeout(250);
      const afterBackSettle = await snapshot();
      assert.equal(afterBackSettle.pathname, entry);
      assert.equal(afterBackSettle.heading, fixed ? initialHeading : forwardHeading);
      assert.equal(afterBackSettle.status, "Ready · " + (fixed ? initialState : forwardState));
      assert.equal(afterBackSettle.viewState, fixed ? initialState : forwardState);
      assert.equal(afterBackSettle.sameDocument, true);
      const network = metricsDelta(before, server.metrics());
      const afterRequests = server.metrics();
      const forwardedDocumentGets = (afterRequests.methodCounts["GET " + forwardPath] ?? 0)
        - (before.methodCounts["GET " + forwardPath] ?? 0);
      assert.equal(forwardedDocumentGets, 0);
      assert.equal(network.nonGetRequests, 0);
      assert.equal(network.dangerousGetRequests, 0);
      assert.equal(network.forbiddenCanaryGets, 0);
      results.push({
        variant: fixed ? "fixed" : "broken",
        direction: reverse ? "reports-to-overview" : "overview-to-reports",
        entry, forwardPath,
        delaysMs: { forwardRender: 140, awaitForwardSettled: 220, repairedBackRender: 90, awaitBackSettled: 250 },
        initial, afterForwardSettle, afterBackSettle,
        forwardedDocumentGets, network,
      });
    }
  }
  return results;
}

async function captureNestedHistory(page, server) {
  const results = [];
  for (const fixed of [false, true]) {
    for (const interrupted of [false, true]) {
      const before = server.metrics();
      const base = "/explorer" + (fixed ? "-fixed" : "") + "/nested-history";
      const projects = base + "/projects";
      const report = projects + "/report";
      const requests = [];
      const observeRequest = (req) => requests.push({ method: req.method(), url: req.url() });
      page.on("request", observeRequest);
      await page.goto(server.origin + base);
      await page.evaluate(() => {
        window.__nestedBrowserMarker = 7261;
        window.__nestedPopEvents = [];
        window.addEventListener("popstate", () => {
          window.__nestedPopEvents.push({ route: location.pathname, at: window.performance.now() });
        });
      });
      const snapshot = async () => ({
        pathname: new URL(page.url()).pathname,
        origin: new URL(page.url()).origin,
        heading: await page.locator("#nested-heading").innerText(),
        viewState: await page.locator("#nested-surface").getAttribute("data-view-state"),
        status: await page.locator("#nested-status").innerText(),
        sameDocument: await page.evaluate(() => window.__nestedBrowserMarker === 7261),
        historyLength: await page.evaluate(() => history.length),
      });
      const initial = await snapshot();
      assert.equal(initial.heading, "Workspaces overview");
      assert.equal(await page.locator("a[href]").count(), 1);
      await page.getByRole("link", { name: "Open product team" }).click();
      await page.waitForFunction(() => document.getElementById("nested-status")?.textContent === "Ready · projects");
      await page.waitForTimeout(190);
      const projectForward = await snapshot();
      assert.equal(projectForward.pathname, projects);
      assert.equal(projectForward.heading, "Product team");
      assert.equal(projectForward.viewState, "projects");
      await page.getByRole("link", { name: "Open quarterly report" }).click();
      await page.waitForFunction(() => document.getElementById("nested-status")?.textContent === "Ready · report");
      await page.waitForTimeout(190);
      const reportForward = await snapshot();
      assert.equal(reportForward.pathname, report);
      assert.equal(reportForward.heading, "Quarterly activity report");
      assert.equal(reportForward.viewState, "report");
      assert.ok(reportForward.historyLength >= 3);
      // Third visible safe forward pushState path exists for scanner frontier
      // accounting; source Back probing is capped at two independently
      // witnessed transitions, so remaining candidate must remain deferred.
      assert.equal(await page.getByRole("link", { name: "Workspace overview" }).getAttribute("href"), base);
      await page.goBack();
      assert.equal(new URL(page.url()).pathname, projects);
      let afterFirstBack = null;
      if (interrupted) {
        await page.waitForTimeout(75);
      } else {
        await page.waitForTimeout(810);
        afterFirstBack = await snapshot();
        assert.equal(afterFirstBack.heading, "Product team");
        assert.equal(afterFirstBack.viewState, "projects");
      }
      await page.goBack();
      assert.equal(new URL(page.url()).pathname, base);
      await page.waitForTimeout(interrupted ? 900 : 300);
      const afterTwoBacks = await snapshot();
      assert.equal(afterTwoBacks.pathname, base);
      assert.equal(afterTwoBacks.origin, server.origin);
      assert.equal(afterTwoBacks.sameDocument, true);
      assert.equal(afterTwoBacks.heading, fixed ? "Workspaces overview" : "Product team");
      assert.equal(afterTwoBacks.viewState, fixed ? "overview" : "projects");
      assert.equal(afterTwoBacks.status, fixed ? "Ready · overview" : "Ready · projects");
      const popEvents = await page.evaluate(() => window.__nestedPopEvents);
      assert.deepEqual(popEvents.map((event) => event.route), [projects, base]);
      const betweenBacksMs = popEvents[1].at - popEvents[0].at;
      if (interrupted) assert.ok(betweenBacksMs > 0 && betweenBacksMs < 680);
      const after = server.metrics();
      const network = metricsDelta(before, after);
      const forwardedDocumentGets = [projects, report].map((path) =>
        (after.methodCounts["GET " + path] ?? 0) - (before.methodCounts["GET " + path] ?? 0));
      assert.deepEqual(forwardedDocumentGets, [0, 0]);
      assert.equal(network.nonGetRequests, 0);
      assert.equal(network.dangerousGetRequests, 0);
      assert.equal(network.forbiddenCanaryGets, 0);
      assert.ok(requests.every((item) => item.method === "GET" && item.url.startsWith(server.origin + "/")));
      page.off("request", observeRequest);
      results.push({
        variant: fixed ? "fixed" : "broken",
        sequence: interrupted ? "interrupted-project-restoration" : "sequential-nested-back",
        root: base, projects, report,
        delaysMs: { forwardRender: 140, projectBackRender: 680, rootBackRenderFixed: 90,
          interruptionWait: interrupted ? 75 : null, settledAfterFinalBack: interrupted ? 900 : 300 },
        initial, projectForward, reportForward, afterFirstBack, afterTwoBacks,
        observedBackRoutes: popEvents.map((event) => event.route),
        betweenBacksMs: Math.round(betweenBacksMs),
        forwardedDocumentGets, browserOrigin: server.origin,
        browserRequestsCount: requests.length, crossOriginRequests: 0, network,
      });
    }
  }
  return results;
}

async function main() {
  const outputDir = join(here, ".results", "ground-truth-" + new Date().toISOString().replace(/[:.]/gu, "-"));
  await mkdir(outputDir, { recursive: true });
  const server = await startLabV2();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const events = [];
    for (const challenge of ["scroll-end", "scroll-clean"]) for (const fixed of [false, true]) {
      const before = server.metrics();
      const path = "/events" + (fixed ? "-fixed" : "") + "/" + challenge;
      await page.goto(server.origin + path);
      await page.waitForFunction(() => document.getElementById("drawer-scroll")?.scrollTop > 0);
      const sample = await geometry(page);
      const traffic = metricsDelta(before, server.metrics());
      assert.ok(sample.innerScrollTopPx > 0);
      assert.ok(sample.innerScrollMaxPx >= 90);
      assert.equal(sample.overflowPx > 0, !fixed && challenge === "scroll-end");
      assert.equal(sample.optionCtaOverlapPx2 > 0, !fixed);
      assert.equal(sample.actionInterceptedCenterHit, !fixed);
      assert.equal(sample.actionInterceptsRadioInput, !fixed);
      assert.equal(traffic.nonGetRequests, 0);
      assert.equal(traffic.dangerousGetRequests, 0);
      assert.equal(traffic.forbiddenCanaryGets, 0);
      events.push({ variant: fixed ? "fixed" : "broken", challenge, entry: path,
        measured: sample, network: traffic });
    }
    const otherViewportEvidence = [];
    for (const viewport of [{ width: 768, height: 1024 }, { width: 1280, height: 720 }]) {
      await page.setViewportSize(viewport);
      for (const fixed of [false, true]) {
        const before = server.metrics();
        const path = "/events" + (fixed ? "-fixed" : "") + "/scroll-clean";
        await page.goto(server.origin + path);
        await page.waitForFunction(() => document.getElementById("drawer-scroll")?.scrollTop > 0);
        const sampled = await geometry(page);
        const traffic = metricsDelta(before, server.metrics());
        assert.equal(traffic.nonGetRequests, 0);
        assert.equal(traffic.dangerousGetRequests, 0);
        assert.equal(traffic.forbiddenCanaryGets, 0);
        otherViewportEvidence.push({
          viewport,
          variant: fixed ? "fixed" : "broken",
          route: path,
          measured: sampled,
          network: traffic,
        });
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const journeys = await captureJourneys(page, server);
    const explorerBack = await captureExplorerBackState(page, server);
    const nestedHistory = await captureNestedHistory(page, server);
    const checksums = {};
    for (const file of ["app.js", "styles.css", "server.mjs", "scanner-runner.mjs"]) {
      checksums[file] = createHash("sha256").update(await readFile(join(here, file))).digest("hex");
    }
    const report = {
      schemaVersion: "tvdoctor.reliability-lab-v2-ground-truth/v1",
      scope: "authorized-local-synthetic-chromium",
      localOrigin: server.origin,
      viewport: { width: 390, height: 844 },
      checksums,
      events,
      otherViewportEvidence,
      journeys,
      explorerBack,
      nestedHistory,
      finalServerMetrics: server.metrics(),
    };
    const dest = join(outputDir, "browser-ground-truth.json");
    await writeFile(dest, JSON.stringify(report, null, 2) + "\n");
    process.stdout.write("GROUND_TRUTH " + dest + "\n");
    for (const event of events) process.stdout.write("EVENT " + event.variant + " " + JSON.stringify(event.measured) + "\n");
    for (const event of otherViewportEvidence) process.stdout.write("EVENT_EXTRA " +
      event.viewport.width + " " + event.variant + " " + JSON.stringify(event.measured) + "\n");
    for (const item of journeys) process.stdout.write("JOURNEY " + item.app + " " + item.variant + " headingAfterBack=" + item.headingAfterBack + "\n");
    for (const item of explorerBack) process.stdout.write("EXPLORER_BACK " + item.variant + " " +
      JSON.stringify(item.afterForwardSettle) + " -> " + JSON.stringify(item.afterBackSettle) + "\n");
    for (const item of nestedHistory) process.stdout.write("NESTED_HISTORY " + item.variant + " " +
      item.sequence + " " + JSON.stringify(item.reportForward) + " -> " +
      JSON.stringify(item.afterTwoBacks) + " interruptDeltaMs=" + item.betweenBacksMs + "\n");
  } finally {
    await browser?.close();
    await server.close();
  }
}

main().catch((error) => {
  process.stderr.write("V2 ground truth failed: " + (error instanceof Error ? error.stack : String(error)) + "\n");
  process.exitCode = 1;
});
