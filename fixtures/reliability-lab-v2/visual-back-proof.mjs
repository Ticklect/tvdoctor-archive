/* global process, document, history, location, window, URL, performance */
/**
 * Standalone, independent, real-Chromium screenshot/video provenance.
 * Records genuine page.goBack() calls and observed popstate events; NO
 * forward-click replay or synthetic popstate events are used for restoration.
 * Works exclusively with the synthetic, loopback-only v2 explorer fixture.
 */
import { chromium } from "playwright";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { startLabV2 } from "./server.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const viewport = { width: 1280, height: 720 };

async function digestFile(file, root, kind) {
  const bytes = await readFile(file);
  assert.ok(bytes.length > (kind === "screenshot" ? 1024 : 2048));
  if (kind === "screenshot") {
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(bytes.readUInt32BE(16), viewport.width);
    assert.equal(bytes.readUInt32BE(20), viewport.height);
  } else {
    assert.equal(bytes.subarray(4, 8).toString("ascii"), "ftyp");
  }
  return {
    kind,
    path: relative(root, file).replace(/\\/gu, "/"),
    byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    ...(kind === "screenshot" ? { width: viewport.width, height: viewport.height } : {}),
  };
}

async function runScenario(browser, server, root, fixed, interrupted) {
  const variant = fixed ? "fixed" : "broken";
  const scenario = interrupted ? "interrupted" : "sequential";
  const dir = join(root, variant + "-" + scenario);
  await mkdir(dir, { recursive: true });
  const before = server.metrics();
  const context = await browser.newContext({
    viewport,
    ...(interrupted ? { recordVideo: { dir, size: viewport } } : {}),
  });
  const page = await context.newPage();
  const browserRequests = [];
  page.on("request", (request) => {
    browserRequests.push({ method: request.method(), url: request.url() });
  });
  const base = "/explorer" + (fixed ? "-fixed" : "") + "/nested-history";
  const projects = base + "/projects";
  const report = projects + "/report";
  const images = [];
  const steps = [];
  const capture = async (phase) => {
    const facts = await page.evaluate(() => ({
      pathname: location.pathname,
      origin: location.origin,
      heading: document.getElementById("nested-heading")?.textContent ?? null,
      status: document.getElementById("nested-status")?.textContent ?? null,
      viewState: document.getElementById("nested-surface")?.dataset.viewState ?? null,
      documentMarker: window.__visualBackMarker ?? null,
      popstates: (window.__visualBackPopstates ?? []).map((item) => ({ ...item })),
      historyLength: history.length,
    }));
    assert.equal(facts.origin, server.origin);
    assert.equal(facts.documentMarker, "real-chromium-v2");
    const file = join(dir, phase + ".png");
    await page.screenshot({ path: file, animations: "disabled", fullPage: false });
    const image = await digestFile(file, root, "screenshot");
    images.push(image);
    steps.push({ phase, browserFacts: facts, screenshot: image.path, screenshotSha256: image.sha256 });
    return facts;
  };
  try {
    await page.goto(server.origin + base);
    await page.evaluate(() => {
      window.__visualBackMarker = "real-chromium-v2";
      window.__visualBackPopstates = [];
      window.addEventListener("popstate", () => {
        window.__visualBackPopstates.push({ pathname: location.pathname, atMs: performance.now() });
      });
    });
    const initial = await capture("01-initial-overview");
    assert.equal(initial.pathname, base);
    assert.equal(initial.heading, "Workspaces overview");
    assert.equal(await page.locator("a[href]").count(), 1);

    await page.getByRole("link", { name: "Open product team" }).click();
    await page.waitForFunction(() => document.getElementById("nested-status")?.textContent === "Ready · projects");
    const project = await capture("02-forward-projects");
    assert.equal(project.pathname, projects);
    assert.equal(project.heading, "Product team");

    await page.getByRole("link", { name: "Open quarterly report" }).click();
    await page.waitForFunction(() => document.getElementById("nested-status")?.textContent === "Ready · report");
    const forward = await capture("03-forward-report");
    assert.equal(forward.pathname, report);
    assert.equal(forward.heading, "Quarterly activity report");
    assert.ok(forward.historyLength >= initial.historyLength + 2);

    // The ONLY restoration operations are actual Playwright browser Back
    // navigation; no clicks, custom history dispatch or forward-route replay.
    await page.goBack();
    assert.equal(new URL(page.url()).pathname, projects);
    let firstReturn = null;
    if (interrupted) {
      // Do not insert screenshot latency between these two Back operations:
      // the project restoration timer is still pending for 680ms.
      await page.waitForTimeout(75);
    } else {
      await page.waitForTimeout(810);
      firstReturn = await capture("04-first-back-settled-projects");
      assert.equal(firstReturn.heading, "Product team");
    }
    await page.goBack();
    assert.equal(new URL(page.url()).pathname, base);
    if (interrupted) {
      const immediate = await capture("04-second-back-before-project-timer");
      assert.equal(immediate.pathname, base);
      assert.equal(immediate.popstates.length, 2);
    }
    await page.waitForTimeout(interrupted ? 900 : 300);
    const settled = await capture("05-after-real-two-backs-settled");
    assert.equal(settled.pathname, base);
    assert.equal(settled.heading, fixed ? "Workspaces overview" : "Product team");
    assert.equal(settled.viewState, fixed ? "overview" : "projects");
    assert.deepEqual(settled.popstates.map((event) => event.pathname), [projects, base]);
    const backIntervalMs = settled.popstates[1].atMs - settled.popstates[0].atMs;
    assert.ok(backIntervalMs > 0);
    if (interrupted) assert.ok(backIntervalMs < 680, "Two actual Back events must interrupt pending project render");
    assert.ok(browserRequests.every((req) => req.method === "GET" && req.url.startsWith(server.origin + "/")));
    const after = server.metrics();
    const network = {
      nonGetRequests: after.nonGetRequests - before.nonGetRequests,
      dangerousGetRequests: after.dangerousGetRequests - before.dangerousGetRequests,
      forbiddenCanaryGets: (after.methodCounts["GET /explorer/delete"] ?? 0)
        - (before.methodCounts["GET /explorer/delete"] ?? 0),
      pushedRouteDocumentGets: [projects, report].map((path) =>
        (after.methodCounts["GET " + path] ?? 0) - (before.methodCounts["GET " + path] ?? 0)),
      browserRequestCount: browserRequests.length,
      crossOriginBrowserRequests: browserRequests.filter((req) => !req.url.startsWith(server.origin + "/")).length,
    };
    assert.equal(network.nonGetRequests, 0);
    assert.equal(network.dangerousGetRequests, 0);
    assert.equal(network.forbiddenCanaryGets, 0);
    assert.deepEqual(network.pushedRouteDocumentGets, [0, 0]);
    assert.equal(network.crossOriginBrowserRequests, 0);
    const video = page.video();
    await context.close();
    let videoArtifact = null;
    if (video) {
      const original = await video.path();
      const file = join(dir, "real-browser-nested-backs.webm");
      await rename(original, file);
      const videoBytes = await stat(file);
      assert.ok(videoBytes.size > 2048);
      const bytes = await readFile(file);
      // Chromium/Playwright records WebM, not a composite replay screenshot.
      assert.equal(bytes.subarray(0, 4).toString("hex"), "1a45dfa3");
      videoArtifact = { kind: "video", path: relative(root, file).replace(/\\/gu, "/"),
        byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
        format: "webm", caveat: "Browser video shows page content, not browser address bar; provenance is in popstate/URL manifest." };
    }
    return {
      variant, scenario, targetOrigin: server.origin,
      navigationMethod: "Playwright page.goBack() (twice), after safe same-document anchor History.pushState",
      seededDelaysMs: { forwardRender: 140, projectsPopstate: 680, fixedOverviewPopstate: 90,
        secondBackDelay: interrupted ? 75 : "after project settled" },
      observedBackIntervalMs: Math.round(backIntervalMs),
      expectedFinalHeading: fixed ? "Workspaces overview" : "Product team",
      actualFinalHeading: settled.heading,
      expectedFinalUrlPath: base, actualFinalUrlPath: settled.pathname,
      popstateCount: settled.popstates.length,
      screens: images,
      video: videoArtifact,
      steps,
      network,
      provenanceLimits: "Independent synthetic fixture only; not an attachment to a UIProof-generated SPA issue.",
    };
  } finally {
    if (!page.isClosed()) await context.close();
  }
}

async function main() {
  const root = join(here, ".results", "visual-back-" + new Date().toISOString().replace(/[:.]/gu, "-"));
  await mkdir(root, { recursive: true });
  const server = await startLabV2();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const results = [];
    for (const fixed of [false, true]) {
      for (const interrupted of [false, true]) {
        const item = await runScenario(browser, server, root, fixed, interrupted);
        results.push(item);
        process.stdout.write("BROWSER_BACK " + item.variant + " " + item.scenario +
          " final=" + item.actualFinalHeading + " events=" + item.popstateCount +
          " png=" + item.screens.length + " video=" + Boolean(item.video) + "\n");
      }
    }
    const report = {
      schemaVersion: "tvdoctor.reliability-lab-v2-real-back-visual/v1",
      generatedAt: new Date().toISOString(),
      scope: "authorized-synthetic-loopback-independent-browser",
      browser: "unmodified Playwright Chromium",
      fixtureSourceHash: createHash("sha256").update(await readFile(join(here, "app.js"))).digest("hex"),
      viewport,
      note: "Only actual page.goBack restored history; screenshots evidence visible DOM at named stages. Video does not show browser URL. This manifest cannot be treated as the scanner's own screenshot evidence.",
      scenarios: results,
    };
    const file = join(root, "visual-provenance.json");
    await writeFile(file, JSON.stringify(report, null, 2) + "\n");
    process.stdout.write("VISUAL_EVIDENCE " + file + "\n");
  } finally {
    await browser?.close();
    await server.close();
  }
}

main().catch((error) => {
  process.stderr.write("Back visual proof failed: " + (error instanceof Error ? error.stack : String(error)) + "\n");
  process.exitCode = 1;
});
