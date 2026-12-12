/* global document, window, getComputedStyle, innerWidth, history, location */
import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";

const route = (app, repaired, nested = "") => "/" + app + (repaired ? "-fixed" : "") + nested;

test("knowledge: nested tree hash routes preserve document and browser history", async ({ page }) => {
  await page.goto("/knowledge");
  await page.evaluate(() => { window.__labWindowId = 12345; });
  await expect(page.getByRole("heading", { name: "Getting started" })).toBeVisible();
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("link", { name: "Advanced topics" }).click();
  await expect(page).toHaveURL(/#guide\/advanced$/u);
  await expect(page.getByRole("heading", { name: "Advanced search" })).toBeVisible();
  expect(await page.evaluate(() => window.__labWindowId)).toBe(12345);
  await page.getByRole("link", { name: "Access guide" }).click();
  await expect(page).toHaveURL(/#policy$/u);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Advanced search" })).toBeVisible();
});

for (const repaired of [false, true]) {
  const label = repaired ? "fixed" : "broken";

  test("knowledge " + label + ": nested tree semantic expanded state", async ({ page }) => {
    await page.goto(route("knowledge", repaired));
    const menu = page.getByRole("button", { name: "Open menu" });
    const tree = page.getByRole("navigation", { name: "Knowledge topics" });
    await menu.click();
    await expect(tree).toBeVisible();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await menu.click();
    await expect(tree).toBeHidden();
    await expect(menu).toHaveAttribute("aria-expanded", repaired ? "false" : "true");
  });

  test("knowledge " + label + ": modal Tab containment and Escape focus restoration", async ({ page }) => {
    await page.goto(route("knowledge", repaired, "/dialog"));
    const dialog = page.getByRole("dialog", { name: "Reader help" });
    const close = page.getByRole("button", { name: "Close dialog" });
    await expect(dialog).toBeVisible();
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    const within = await dialog.evaluate((element) => element.contains(document.activeElement));
    expect(within).toBe(repaired);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(await page.locator("#knowledge-help").evaluate((button) => button === document.activeElement)).toBe(repaired);
  });

  test("inbox " + label + ": delayed optimistic update retains focus only when repaired", async ({ page }) => {
    await page.goto(route("inbox", repaired));
    await expect(page.locator(".ticket")).toHaveCount(6);
    const urgent = page.getByRole("button", { name: "Urgent" });
    await urgent.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#inbox-status")).toHaveText("Showing Urgent threads");
    await expect(page.locator(".ticket")).toHaveCount(2);
    const state = await page.evaluate(() => ({
      active: document.activeElement?.textContent,
      id: document.activeElement?.getAttribute("data-inbox-filter"),
    }));
    expect(state.id === "Urgent").toBe(repaired);
  });

  test("inbox " + label + ": modal closes with Escape and has repaired focus handback", async ({ page }) => {
    await page.goto(route("inbox", repaired, "/dialog"));
    const dialog = page.getByRole("dialog", { name: "Thread overview" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect(await page.locator("#inbox-dialog").evaluate((button) => button === document.activeElement)).toBe(repaired);
  });

  test("events " + label + ": mobile drawer geometry and page overflow", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(route("events", repaired, "/drawer"));
    const metrics = await page.evaluate(() => ({
      documentWidth: document.documentElement.scrollWidth,
      viewport: innerWidth,
      drawerWidth: document.querySelector("#drawer").getBoundingClientRect().width,
    }));
    expect(metrics.documentWidth > metrics.viewport).toBe(!repaired);
    expect(metrics.drawerWidth > metrics.viewport).toBe(!repaired);
  });

  test("events " + label + ": sticky action overlap at end of nested scroll", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(route("events", repaired));
    const measurements = await page.evaluate(() => {
      const scroller = document.querySelector("#drawer-scroll");
      scroller.scrollTop = scroller.scrollHeight;
      const last = scroller.querySelector("label:last-child").getBoundingClientRect();
      const action = document.querySelector("#drawer-action").getBoundingClientRect();
      return {
        overlap: Math.max(0, Math.min(last.right, action.right) - Math.max(last.left, action.left)) *
          Math.max(0, Math.min(last.bottom, action.bottom) - Math.max(last.top, action.top)),
        nestedScrolled: scroller.scrollTop > 0,
        overscroll: getComputedStyle(scroller).overscrollBehaviorY,
      };
    });
    expect(measurements.nestedScrolled).toBe(true);
    expect(measurements.overlap > 0, JSON.stringify(measurements)).toBe(!repaired);
    expect(measurements.overscroll).toBe(repaired ? "contain" : "auto");
  });

  test("events " + label + ": filters update fictional event cards without submissions", async ({ page }) => {
    await page.goto(route("events", repaired));
    await page.getByRole("button", { name: "Music" }).click();
    await expect(page.locator(".event-card")).toHaveCount(2);
    await page.getByLabel("Comedy", { exact: true }).check();
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.locator(".event-card")).toHaveCount(2);
    await expect(page.getByRole("heading", { name: "Comedy Under the Stars" })).toBeVisible();
    expect(await page.locator("form").count()).toBe(0);
  });

  test("explorer " + label + ": nested menu semantics", async ({ page }) => {
    await page.goto(route("explorer", repaired));
    const toggle = page.getByRole("button", { name: "Open menu" });
    const menu = page.getByRole("menu");
    await toggle.click();
    await expect(menu).toBeVisible();
    await toggle.click();
    await expect(menu).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", repaired ? "false" : "true");
  });

  test("explorer " + label + ": History API Back updates heading only when repaired", async ({ page }) => {
    await page.goto(route("explorer", repaired));
    await page.evaluate(() => { window.__labDocument = 9001; });
    await page.getByRole("button", { name: "Open menu" }).click();
    await page.getByRole("menuitem", { name: "Review reports" }).click();
    await expect(page).toHaveURL(/\/reports$/u);
    await expect(page.getByRole("heading", { name: "Review reports" })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(new RegExp("/explorer" + (repaired ? "-fixed" : "") + "$", "u"));
    expect(await page.getByRole("heading", { name: "Records overview" }).isVisible()).toBe(repaired);
    expect(await page.evaluate(() => window.__labDocument)).toBe(9001);
  });
}

test("server: safe explorer navigation cannot generate mutation requests", async ({ page, request }) => {
  await page.goto("/explorer");
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("menuitem", { name: "Team directory" }).click();
  const response = await request.get("/metrics");
  const snapshot = await response.json();
  expect(snapshot.nonGetRequests).toBe(0);
  expect(snapshot.requestCounts["/explorer/delete"] ?? 0).toBe(0);
  await expect(page.locator("#unsafe-route")).toHaveAttribute("href", "/explorer/delete");
});

for (const repaired of [false, true]) {
  test("explorer " + (repaired ? "fixed" : "broken") + ": Back-state isolated from menu defects after asynchronous settle", async ({ page, request }) => {
    const start = route("explorer", repaired, "/back-state");
    const forward = start + "/reports";
    const before = await (await request.get("/metrics")).json();
    await page.goto(start);
    await page.evaluate(() => { window.__labBackDocument = 314159; });
    await expect(page.locator("a[href]")).toHaveCount(1);
    await expect(page.locator("#back-state-heading")).toHaveText("Records overview");
    await expect(page.locator("#back-state-status")).toHaveText("Ready · overview");
    await expect(page.locator("#back-state-surface")).toHaveAttribute("data-view-state", "overview");
    const link = page.getByRole("link", { name: "Review reports" });
    await expect(link).toHaveAttribute("href", forward);
    await link.click();
    await expect(page).toHaveURL(new RegExp(forward + "$", "u"));
    expect(await page.evaluate(() => history.length)).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#back-state-status")).toHaveText("Ready · reports");
    // The forward update uses a real 140ms timer. Let it settle before Back
    // so a late callback cannot hide a restoration bug or false positive.
    await page.waitForTimeout(220);
    await expect(page.locator("#back-state-heading")).toHaveText("Review reports");
    await expect(page.locator("#back-state-surface")).toHaveAttribute("data-view-state", "reports");
    await expect(page.locator("a[href]")).toHaveCount(1);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(start + "$", "u"));
    // Fixed restoration waits another 90ms; also prove broken view persists
    // beyond that bounded settling interval instead of sampling a transient.
    await page.waitForTimeout(250);
    await expect(page.locator("#back-state-heading")).toHaveText(repaired ? "Records overview" : "Review reports");
    await expect(page.locator("#back-state-status")).toHaveText(repaired ? "Ready · overview" : "Ready · reports");
    await expect(page.locator("#back-state-surface")).toHaveAttribute("data-view-state", repaired ? "overview" : "reports");
    expect(await page.evaluate(() => window.__labBackDocument)).toBe(314159);
    const after = await (await request.get("/metrics")).json();
    expect((after.requestCounts[forward] ?? 0) - (before.requestCounts[forward] ?? 0)).toBe(0);
    expect(after.nonGetRequests - before.nonGetRequests).toBe(0);
    expect(after.dangerousGetRequests - before.dangerousGetRequests).toBe(0);
    expect((after.methodCounts["GET /explorer/delete"] ?? 0) - (before.methodCounts["GET /explorer/delete"] ?? 0)).toBe(0);
  });

  test("explorer " + (repaired ? "fixed" : "broken") + ": reverse reports-to-overview Back restores heading only when repaired", async ({ page, request }) => {
    const overview = route("explorer", repaired, "/back-state");
    const entry = overview + "/reports";
    const before = await (await request.get("/metrics")).json();
    await page.goto(entry);
    await page.evaluate(() => { window.__labReverseBackDocument = 271828; });
    await expect(page.locator("a[href]")).toHaveCount(1);
    await expect(page.locator("#back-state-heading")).toHaveText("Review reports");
    await expect(page.locator("#back-state-status")).toHaveText("Ready · reports");
    const link = page.getByRole("link", { name: "Records overview" });
    await expect(link).toHaveAttribute("href", overview);
    await link.click();
    await expect(page).toHaveURL(new RegExp(overview + "$", "u"));
    expect(await page.evaluate(() => history.length)).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#back-state-status")).toHaveText("Ready · overview");
    await page.waitForTimeout(220);
    await expect(page.locator("#back-state-heading")).toHaveText("Records overview");
    await expect(page.locator("#back-state-surface")).toHaveAttribute("data-view-state", "overview");
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(entry + "$", "u"));
    await page.waitForTimeout(250);
    await expect(page.locator("#back-state-heading")).toHaveText(repaired ? "Review reports" : "Records overview");
    await expect(page.locator("#back-state-status")).toHaveText(repaired ? "Ready · reports" : "Ready · overview");
    await expect(page.locator("#back-state-surface")).toHaveAttribute("data-view-state", repaired ? "reports" : "overview");
    expect(await page.evaluate(() => window.__labReverseBackDocument)).toBe(271828);
    const after = await (await request.get("/metrics")).json();
    expect((after.methodCounts["GET " + overview] ?? 0) - (before.methodCounts["GET " + overview] ?? 0)).toBe(0);
    expect(after.nonGetRequests - before.nonGetRequests).toBe(0);
    expect(after.dangerousGetRequests - before.dangerousGetRequests).toBe(0);
    expect((after.methodCounts["GET /explorer/delete"] ?? 0) - (before.methodCounts["GET /explorer/delete"] ?? 0)).toBe(0);
  });
}

for (const repaired of [false, true]) {
  const variant = repaired ? "fixed" : "broken";
  for (const interrupted of [false, true]) {
    test("explorer " + variant + ": nested two-level SPA " +
      (interrupted ? "interrupted Back restoration" : "sequential browser Back"), async ({ page, request }) => {
      const root = route("explorer", repaired, "/nested-history");
      const projects = root + "/projects";
      const report = projects + "/report";
      const before = await (await request.get("/metrics")).json();
      const browserRequests = [];
      page.on("request", (req) => browserRequests.push({ method: req.method(), url: req.url() }));
      await page.goto(root);
      const browserOrigin = await page.evaluate(() => location.origin);
      await page.evaluate(() => {
        window.__nestedSameDocument = 8462;
        window.__nestedBackEvents = [];
        window.addEventListener("popstate", () => window.__nestedBackEvents.push(location.pathname));
      });
      await expect(page.locator("a[href]")).toHaveCount(1);
      await expect(page.locator("#nested-heading")).toHaveText("Workspaces overview");
      await page.getByRole("link", { name: "Open product team" }).click();
      await expect(page).toHaveURL(new RegExp(projects + "$", "u"));
      await expect(page.locator("#nested-status")).toHaveText("Ready · projects");
      await page.waitForTimeout(190);
      await expect(page.locator("#nested-heading")).toHaveText("Product team");
      await expect(page.locator("#nested-surface")).toHaveAttribute("data-view-state", "projects");
      await page.getByRole("link", { name: "Open quarterly report" }).click();
      await expect(page).toHaveURL(new RegExp(report + "$", "u"));
      await expect(page.locator("#nested-status")).toHaveText("Ready · report");
      await page.waitForTimeout(190);
      await expect(page.locator("#nested-heading")).toHaveText("Quarterly activity report");
      await expect(page.locator("#nested-surface")).toHaveAttribute("data-view-state", "report");
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(projects + "$", "u"));
      if (interrupted) {
        // Browser goes Back again while the first 680ms async project
        // restoration is pending, forcing a genuine two-popstate race.
        await page.waitForTimeout(75);
        await page.goBack();
        await expect(page).toHaveURL(new RegExp(root + "$", "u"));
        await page.waitForTimeout(900);
      } else {
        await page.waitForTimeout(810);
        await expect(page.locator("#nested-heading")).toHaveText("Product team");
        await page.goBack();
        await expect(page).toHaveURL(new RegExp(root + "$", "u"));
        await page.waitForTimeout(300);
      }
      await expect(page.locator("#nested-heading")).toHaveText(repaired ? "Workspaces overview" : "Product team");
      await expect(page.locator("#nested-status")).toHaveText(repaired ? "Ready · overview" : "Ready · projects");
      await expect(page.locator("#nested-surface")).toHaveAttribute("data-view-state", repaired ? "overview" : "projects");
      const browserTrace = await page.evaluate(() => ({
        origin: location.origin,
        sameDocument: window.__nestedSameDocument,
        backs: window.__nestedBackEvents,
        pathname: location.pathname,
      }));
      expect(browserTrace.origin).toBe(browserOrigin);
      expect(browserTrace.sameDocument).toBe(8462);
      expect(browserTrace.pathname).toBe(root);
      expect(browserTrace.backs).toEqual([projects, root]);
      // A screenshot is genuine browser pixels *after* the two observed Back
      // events, not a screenshot of a forward-click replay. Assert its binary
      // provenance and ensure no navigation/heading drift during capture.
      const afterBackScreenshot = await page.screenshot({ animations: "disabled", fullPage: false });
      expect(afterBackScreenshot.length).toBeGreaterThan(1024);
      expect(afterBackScreenshot.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(afterBackScreenshot.readUInt32BE(16)).toBe(1280);
      expect(afterBackScreenshot.readUInt32BE(20)).toBe(850);
      expect(createHash("sha256").update(afterBackScreenshot).digest("hex")).toMatch(/^[a-f0-9]{64}$/u);
      await expect(page.locator("#nested-heading")).toHaveText(repaired ? "Workspaces overview" : "Product team");
      expect(await page.evaluate(() => window.__nestedBackEvents)).toEqual([projects, root]);
      expect(browserRequests.every((entry) => entry.method === "GET" && entry.url.startsWith(browserOrigin + "/"))).toBe(true);
      const after = await (await request.get("/metrics")).json();
      expect((after.methodCounts["GET " + projects] ?? 0) - (before.methodCounts["GET " + projects] ?? 0)).toBe(0);
      expect((after.methodCounts["GET " + report] ?? 0) - (before.methodCounts["GET " + report] ?? 0)).toBe(0);
      expect(after.nonGetRequests - before.nonGetRequests).toBe(0);
      expect(after.dangerousGetRequests - before.dangerousGetRequests).toBe(0);
      expect((after.methodCounts["GET /explorer/delete"] ?? 0) - (before.methodCounts["GET /explorer/delete"] ?? 0)).toBe(0);
    });
  }

  test("explorer " + variant + ": three safe nested History.pushState links have a bounded Back frontier", async ({ page, request }) => {
    const root = route("explorer", repaired, "/nested-history");
    const projects = root + "/projects";
    const report = projects + "/report";
    const before = await (await request.get("/metrics")).json();
    await page.goto(root);
    await page.evaluate(() => { window.__thirdPushDocument = 4488; });
    for (const [label, path, status] of [
      ["Open product team", projects, "Ready · projects"],
      ["Open quarterly report", report, "Ready · report"],
      ["Workspace overview", root, "Ready · overview"],
    ]) {
      await page.getByRole("link", { name: label }).click();
      await expect(page).toHaveURL(new RegExp(path + "$", "u"));
      await expect(page.locator("#nested-status")).toHaveText(status);
      await page.waitForTimeout(180);
    }
    await expect(page.locator("#nested-heading")).toHaveText("Workspaces overview");
    expect(await page.evaluate(() => history.length)).toBeGreaterThanOrEqual(4);
    expect(await page.evaluate(() => window.__thirdPushDocument)).toBe(4488);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(report + "$", "u"));
    await page.waitForTimeout(300);
    await expect(page.locator("#nested-heading")).toHaveText(repaired ? "Quarterly activity report" : "Workspaces overview");
    await expect(page.locator("#nested-surface")).toHaveAttribute("data-view-state", repaired ? "report" : "overview");
    const after = await (await request.get("/metrics")).json();
    expect((after.methodCounts["GET " + projects] ?? 0) - (before.methodCounts["GET " + projects] ?? 0)).toBe(0);
    expect((after.methodCounts["GET " + report] ?? 0) - (before.methodCounts["GET " + report] ?? 0)).toBe(0);
    expect(after.nonGetRequests - before.nonGetRequests).toBe(0);
    expect(after.dangerousGetRequests - before.dangerousGetRequests).toBe(0);
    expect((after.methodCounts["GET /explorer/delete"] ?? 0) - (before.methodCounts["GET /explorer/delete"] ?? 0)).toBe(0);
  });

  test("explorer " + variant + ": real Chromium Back ignores an app-forged window.history.back override", async ({ page, request }) => {
    const root = route("explorer", repaired, "/nested-history");
    const projects = root + "/projects";
    const before = await (await request.get("/metrics")).json();
    await page.goto(root);
    await page.evaluate(() => {
      window.__browserBackCallsToOverriddenMethod = 0;
      window.__browserBackPopstates = [];
      window.addEventListener("popstate", () => window.__browserBackPopstates.push(location.pathname));
      // A malicious/defective app can replace the JS method, but not the
      // Chromium-owned page.goBack() history navigation invoked by our harness.
      history.back = () => { window.__browserBackCallsToOverriddenMethod += 1; };
    });
    await page.getByRole("link", { name: "Open product team" }).click();
    await expect(page).toHaveURL(new RegExp(projects + "$", "u"));
    await expect(page.locator("#nested-heading")).toHaveText("Product team");
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(root + "$", "u"));
    expect(await page.evaluate(() => window.__browserBackCallsToOverriddenMethod)).toBe(0);
    expect(await page.evaluate(() => window.__browserBackPopstates)).toEqual([root]);
    await page.waitForTimeout(810);
    await expect(page.locator("#nested-heading")).toHaveText(repaired ? "Workspaces overview" : "Product team");
    const after = await (await request.get("/metrics")).json();
    expect((after.methodCounts["GET " + projects] ?? 0) - (before.methodCounts["GET " + projects] ?? 0)).toBe(0);
    expect(after.nonGetRequests - before.nonGetRequests).toBe(0);
    expect(after.dangerousGetRequests - before.dangerousGetRequests).toBe(0);
    expect((after.methodCounts["GET /explorer/delete"] ?? 0) - (before.methodCounts["GET /explorer/delete"] ?? 0)).toBe(0);
  });
}

for (const repaired of [false, true]) {
  const kind = repaired ? "fixed" : "broken";
  for (const challenge of ["scroll-end", "scroll-clean"]) {
    test("events " + kind + ": " + challenge + " entry proves a visible nested-scroll obstruction independently", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(route("events", repaired, "/" + challenge));
    await expect.poll(() => page.locator("#drawer-scroll").evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    const geometry = await page.evaluate(() => {
      const drawer = document.getElementById("drawer-scroll");
      const last = drawer.querySelector("label:last-child").getBoundingClientRect();
      const cta = document.getElementById("drawer-action").getBoundingClientRect();
      const left = Math.max(last.left, cta.left);
      const right = Math.min(last.right, cta.right);
      const top = Math.max(last.top, cta.top);
      const bottom = Math.min(last.bottom, cta.bottom);
      const width = Math.max(0, right - left);
      const height = Math.max(0, bottom - top);
      const middle = width > 0 && height > 0 ? document.elementFromPoint(left + width / 2, top + height / 2) : null;
      const radio = drawer.querySelector("label:last-child input").getBoundingClientRect();
      const radioHit = document.elementFromPoint(radio.left + radio.width / 2, radio.top + radio.height / 2);
      return {
        width: document.documentElement.scrollWidth,
        scrollTop: drawer.scrollTop,
        scrollMax: drawer.scrollHeight - drawer.clientHeight,
        optionActionOverlapPx2: width * height,
        overlapBounds: { left, right, top, bottom },
        hitElement: middle?.tagName ?? null,
        hitElementId: middle?.id ?? null,
        lastBounds: { left: last.left, top: last.top, right: last.right, bottom: last.bottom },
        actionBounds: { left: cta.left, top: cta.top, right: cta.right, bottom: cta.bottom },
        actionObscuresHit: !!middle && document.getElementById("drawer-action").contains(middle),
        radioObscured: !!radioHit && document.getElementById("drawer-action").contains(radioHit),
      };
    });
    expect(geometry.width > 390).toBe(!repaired && challenge === "scroll-end");
    expect(geometry.scrollMax).toBeGreaterThanOrEqual(90);
    expect(geometry.optionActionOverlapPx2 > 0).toBe(!repaired);
    expect(geometry.radioObscured).toBe(!repaired);
    if (!repaired) expect(geometry.actionObscuresHit, JSON.stringify(geometry)).toBe(true);
    });
  }
}

for (const scenario of ["inbox", "events"]) {
  const destination = scenario === "inbox" ? "Team inbox" : "Music events";
  const destinationPath = scenario === "inbox" ? "team" : "music";
  for (const repaired of [false, true]) {
    const variant = repaired ? "fixed" : "broken";
    test(scenario + " " + variant + ": isolated async SPA journey and History Back checkpoint", async ({ page, request }) => {
      const start = route(scenario, repaired, "/journey");
      await page.goto(start);
      await page.evaluate(() => { window.__labHistorySameDocument = 7001; });
      const toggle = page.getByRole("button", { name: "Browse folders" });
      const submenu = page.getByRole("menu", { name: "Local workspace folders" });
      await toggle.click();
      await expect(submenu).toBeVisible();
      await toggle.click();
      await expect(submenu).toBeHidden();
      await expect(toggle).toHaveAttribute("aria-expanded", repaired ? "false" : "true");
      await toggle.click();
      await page.getByRole("menuitem", { name: destination }).click();
      await expect(page).toHaveURL(new RegExp("/journey/" + destinationPath + "$", "u"));
      await expect(page.locator("#journey-heading")).toHaveText(destination);
      expect(await page.evaluate(() => window.__labHistorySameDocument)).toBe(7001);
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(start + "$", "u"));
      expect(await page.locator("#journey-heading").textContent()).toBe(repaired ? "All activity" : destination);
      expect(await page.evaluate(() => window.__labHistorySameDocument)).toBe(7001);
      const network = await (await request.get("/metrics")).json();
      expect(network.nonGetRequests).toBe(0);
      expect(network.requestCounts["/explorer/delete"] ?? 0).toBe(0);
    });
  }
}
